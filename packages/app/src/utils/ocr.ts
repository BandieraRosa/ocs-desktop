import { mkdirSync, existsSync, rmSync, writeFileSync, chmodSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import child_process from 'child_process';
import { Logger } from '../logger';
import { StoreData } from '../store';

/** OCR 模块安装目录：<downloadFolder>/apps/ocr（与资源中心下载解压路径一致） */
const getOcrFolder = () => path.join(StoreData.get().paths.downloadFolder, './apps/ocr');

const logger = Logger('ocr');

/** OCR 模块调用超时（毫秒）：防止 ocr 进程挂起导致 /ocr 请求无限等待 */
const OCR_TIMEOUT_MS = 20_000;

/** 错误信息中 stdout/stderr 片段的最大长度，避免把整段输出塞进 HTTP 响应 */
const OUTPUT_SNIPPET_MAX = 500;

/**
 * 滑块识别结果（与 packages/ocr-cli/ocr_cli.py 的 --det-target 输出契约一致）。
 *
 * ddddocr 1.5.6 固定版本下 slide_match 实际输出：
 *   {'target_x': int, 'target_y': int, 'target': [x1, y1, x2, y2]}
 * - target_y：拼图在 target 画布内的上边距（不是滑块高度，旧注释有误）
 * - target：拼图在背景图中的自然像素 bbox（x1,y1,x2,y2）
 * 多余的 target_x 等字段会被忽略，只保证 target_y/target 两个消费字段有效。
 */
export interface DetResult {
	target_y: number;
	target: [number, number, number, number];
}

/** 一次 OCR 子进程执行的结果快照（供 judgeOcrExecution 做纯函数判定，便于单测） */
export interface OcrExecution {
	/** 进程退出码；未能启动或超时被终止时为 null */
	code: number | null;
	/** 是否因超时被强制终止 */
	timedOut: boolean;
	/** 启动失败原因（如 ENOENT/EACCES），成功启动时为 null */
	spawnError: string | null;
	stdout: string;
	stderr: string;
}

/** 判定结果：成功返回 trim 后的 stdout，失败返回带输出片段的中文 Error */
export type OcrExecutionJudgement = { ok: true; stdout: string } | { ok: false; error: Error };

/**
 * 截取输出片段用于错误信息/日志（去除首尾空白，过长截断）。
 * pyinstaller/ddddocr 失败时可能输出大段 traceback，直接塞进响应会撑爆日志与 HTTP body。
 */
export function snippet(text: string, max = OUTPUT_SNIPPET_MAX): string {
	const trimmed = (text || '').trim();
	return trimmed.length > max ? trimmed.slice(0, max) + '...' : trimmed;
}

/**
 * 解析滑块识别结果。
 *
 * ocr_cli.py 直接用 Python print(dict) 输出单引号 dict
 * （如 {'target_x': 0, 'target_y': 52, 'target': [1,2,3,4]}），
 * 客户端契约是把单引号替换为双引号后 JSON.parse；此处额外校验消费字段类型，
 * 避免把半截输出/错误信息当成识别结果返回给自动化脚本。
 *
 * @param stdout 模块原始 stdout
 */
export function parseDetResult(stdout: string): DetResult {
	const text = (stdout || '').trim().replace(/'/g, '"');
	if (!text) {
		throw new Error('OCR 滑块识别失败：模块输出为空');
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error('OCR 滑块识别失败：无法解析模块输出（' + snippet(stdout) + '）');
	}
	const raw = data as { target_y?: unknown; target?: unknown };
	const target = raw?.target;
	if (
		typeof raw?.target_y !== 'number' ||
		!Array.isArray(target) ||
		target.length !== 4 ||
		!target.every((n) => typeof n === 'number')
	) {
		throw new Error('OCR 滑块识别失败：输出格式不符合契约（' + snippet(stdout) + '）');
	}
	const [x1, y1, x2, y2] = target as number[];
	return { target_y: raw.target_y, target: [x1, y1, x2, y2] as [number, number, number, number] };
}

/**
 * OCR 可执行文件名（不同平台构建产物文件名不同）。
 * win32 用 ocr.exe；Linux/macOS 用无后缀的 ocr。
 */
export function getOCRFileName(platform: string = process.platform): string {
	return platform === 'win32' ? 'ocr.exe' : 'ocr';
}

/**
 * 判定一次 OCR 子进程执行是否成功（纯函数，单测覆盖失败/成功策略）。
 *
 * 策略：
 * - 退出码 0 且 stdout 非空 → 成功，返回 trim 后的 stdout；
 *   stderr 非空不算失败（Linux 下 PyInstaller/onnxruntime 可能输出无害告警），由调用方记日志；
 * - 启动失败 / 超时 / 退出码非 0 / stdout 为空 → 失败，返回带 stderr/stdout 片段的中文 Error。
 */
export function judgeOcrExecution(operation: string, execution: OcrExecution): OcrExecutionJudgement {
	// 超时优先判定：部分 Node 版本超时会把 error.code 置为 ETIMEDOUT 字符串，不能误报为「无法启动」
	if (execution.timedOut) {
		return {
			ok: false,
			error: new Error(buildFailureMessage(operation, execution, `执行超时（${OCR_TIMEOUT_MS / 1000} 秒）`))
		};
	}
	if (execution.spawnError) {
		return {
			ok: false,
			error: new Error(buildFailureMessage(operation, execution, `无法启动 OCR 模块（${execution.spawnError}）`))
		};
	}
	if (execution.code !== 0) {
		return {
			ok: false,
			error: new Error(buildFailureMessage(operation, execution, `进程异常退出（退出码 ${execution.code}）`))
		};
	}
	const stdout = execution.stdout.trim();
	if (!stdout) {
		return {
			ok: false,
			error: new Error(buildFailureMessage(operation, execution, '进程退出码为 0 但没有输出识别结果'))
		};
	}
	return { ok: true, stdout };
}

/** 组装失败信息：中文主消息 + stderr/stdout 片段 + 常见原因的可操作提示 */
function buildFailureMessage(operation: string, execution: OcrExecution, reason: string): string {
	const parts = [`OCR ${operation}失败：${reason}`];
	if (execution.stderr.trim()) {
		parts.push(`stderr: ${snippet(execution.stderr)}`);
	}
	if (execution.stdout.trim()) {
		parts.push(`stdout: ${snippet(execution.stdout)}`);
	}
	// 本地手动拷贝/解压后最常见的两类失败，直接给出修复提示
	if (execution.spawnError === 'EACCES') {
		parts.push('请确认模块可执行文件有执行权限（chmod 755 ocr）');
	} else if (execution.spawnError === 'ENOENT') {
		parts.push('请确认 OCR 模块已安装到 <数据目录>/downloads/apps/ocr');
	}
	return parts.join('；');
}

/**
 * 把 execFile 回调参数整理为纯数据快照。
 * execFile 的 error.code 在「进程正常退出但退出码非 0」时是数字，
 * 在「进程未能启动（ENOENT/EACCES）」时是字符串；超时则表现为 killed=true。
 */
function toOcrExecution(error: child_process.ExecFileException | null, stdout: string, stderr: string): OcrExecution {
	const spawnError = error && typeof error.code === 'string' ? error.code : null;
	// execFile 成功时 error 为 null（退出码按 0 处理）；启动失败/超时时 error.code 不是数字
	const code = !error ? 0 : typeof error.code === 'number' ? error.code : null;
	// 超时：被信号终止（Node 只会置 killed，不提供数字退出码；个别版本 code 为 ETIMEDOUT）
	const timedOut = !!error && (error.killed === true || error.code === 'ETIMEDOUT');
	return {
		code,
		timedOut,
		spawnError: timedOut ? null : spawnError,
		stdout: stdout || '',
		stderr: stderr || ''
	};
}

/**
 * 调用 OCR 模块可执行文件。
 *
 * 统一走 execFile + 参数数组：路径/参数不经过 shell 拼接，天然兼容空格与特殊字符
 * （旧实现用 exec 拼命令字符串，靠手写引号防空格，容易在含引号/特殊字符的路径上出错）。
 *
 * @param args 传给模块的参数数组（如 ['--ocr', '/path/img.png']）
 * @param operation 操作名（用于日志与错误信息）
 */
function runOcrExe(args: string[], operation: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const executable = path.join(getOcrFolder(), getOCRFileName());
		logger.log('执行 OCR 模块', executable, args);
		child_process.execFile(
			executable,
			args,
			{ timeout: OCR_TIMEOUT_MS, windowsHide: true, encoding: 'utf-8' },
			(error, stdout, stderr) => {
				const execution = toOcrExecution(error, stdout, stderr);
				const judgement = judgeOcrExecution(operation, execution);
				if (!judgement.ok) {
					logger.error(`OCR ${operation}失败`, execution);
					reject(judgement.error);
					return;
				}
				// 成功但 stderr 非空：旧实现会直接 reject，导致 Linux 下带无害告警的正常识别被判失败；
				// 现在仅记录日志，不影响结果返回
				if (execution.stderr.trim()) {
					logger.warn(`OCR ${operation}成功，但模块输出了 stderr（已忽略）`, snippet(execution.stderr));
				}
				resolve(judgement.stdout);
			}
		);
	});
}

/** 把 base64 图片写入临时缓存目录，返回文件路径列表 */
function writeTempImages(images: string[]): string[] {
	const imgCache = path.join(getOcrFolder(), './img_cache');
	if (!existsSync(imgCache)) {
		mkdirSync(imgCache, { recursive: true });
	}
	return images.map((base64) => {
		const img = path.join(imgCache, randomUUID() + '.png');
		writeFileSync(img, base64, 'base64');
		return img;
	});
}

/** 清理临时图片（静默：清理失败不应影响识别结果返回） */
function removeTempImages(images: string[]) {
	for (const img of images) {
		try {
			if (existsSync(img)) {
				rmSync(img, { force: true });
			}
		} catch (e) {
			logger.warn('清理 OCR 临时图片失败', img, String(e));
		}
	}
}

/**
 * 使用 ddddocr 进行验证码识别
 * @param base64 图片 base64
 */
export async function ocr(base64: string): Promise<string> {
	const [img] = writeTempImages([base64]);
	try {
		return await runOcrExe(['--ocr', img], '识别验证码');
	} finally {
		removeTempImages([img]);
	}
}

/**
 * 使用 ddddocr 进行滑块识别
 *
 * @param det_target_base64 滑块图片
 * @param det_bg_base64 滑块背景图片
 *
 * 返回 target_y（拼图在 target 画布内的上边距）与 target（背景自然像素 bbox）。
 */
export async function det(det_target_base64: string, det_bg_base64: string): Promise<DetResult> {
	const [img1, img2] = writeTempImages([det_target_base64, det_bg_base64]);
	try {
		const stdout = await runOcrExe(['--det-target', img1, '--det-bg', img2], '滑块识别');
		return parseDetResult(stdout);
	} finally {
		removeTempImages([img1, img2]);
	}
}

/** 判断是否能够进行验证码识别 */
export function canOCR(): boolean {
	const ocrPath = path.join(getOcrFolder(), getOCRFileName());
	if (!existsSync(ocrPath)) {
		// 清理错装的异平台包（如 Linux 回退下载了 win32 版：只有 ocr.exe 没有 ocr）。
		// 该包在当前系统必然不可运行，残留会让资源中心误显示「已安装」
		const wrongPkgExe = path.join(getOcrFolder(), 'ocr.exe');
		if (process.platform !== 'win32' && existsSync(wrongPkgExe)) {
			try {
				rmSync(getOcrFolder(), { recursive: true, force: true });
				logger.warn('检测到错装的其他平台 OCR 包（当前系统不可运行），已自动清理');
			} catch (e) {
				logger.error('清理错装 OCR 包失败', { error: String(e) });
			}
		}
		return false;
	}
	// 资源中心下载解压可能丢失 unix 执行位（与 init.chrome 对浏览器可执行文件的处理同理），
	// 非 win32 平台补一次 chmod，避免调用时报 EACCES
	if (process.platform !== 'win32') {
		try {
			chmodSync(ocrPath, 0o755);
		} catch (e) {
			logger.error('chmod ocr executable failed', { ocrPath, error: String(e) });
		}
	}
	return true;
}
