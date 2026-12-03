import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
	parseDetResult,
	getOCRFileName,
	judgeOcrExecution,
	snippet,
	ocr,
	det,
	canOCR,
	type OcrExecution
} from '../src/utils/ocr';

// ── OCR 主进程调用加固（utils/ocr）测试 ──
// 覆盖：滑块结果解析（python 单引号 dict 契约）、可执行文件名平台解析、
// 子进程成功/失败判定策略（exit 0 + 非空 stdout 才算成功，stderr 仅告警不判失败），
// 以及 execFile 调用快速路径（临时图片落地/清理、路径含空格）的集成验证。

// vi.mock 会被提升到模块顶部，先于上方静态 import 生效：
// 隔离 electron 依赖（logger/store），下载目录用可变 mock 指向每个用例的临时目录
const mocks = vi.hoisted(() => ({
	downloadFolder: '',
	logger: {
		log: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn()
	}
}));

vi.mock('../src/logger', () => ({ Logger: () => mocks.logger }));
vi.mock('../src/store', () => ({
	StoreData: {
		get: () => ({ paths: { downloadFolder: mocks.downloadFolder } })
	}
}));

let workDir = '';

beforeEach(() => {
	workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocs-ocr-test-'));
	mocks.downloadFolder = workDir;
	vi.clearAllMocks();
});

afterEach(() => {
	fs.rmSync(workDir, { recursive: true, force: true });
});

/** 写入伪造的 OCR 可执行文件（sh 脚本），模拟真实模块的 stdout/stderr/退出码 */
function writeFakeOcr(script: string) {
	const folder = path.join(mocks.downloadFolder, 'apps', 'ocr');
	fs.mkdirSync(folder, { recursive: true });
	const exe = path.join(folder, getOCRFileName('linux'));
	fs.writeFileSync(exe, '#!/bin/sh\n' + script + '\n');
	fs.chmodSync(exe, 0o755);
	return exe;
}

/** 构造一次子进程执行快照，字段默认成功 */
function execution(overrides: Partial<OcrExecution> = {}): OcrExecution {
	return { code: 0, timedOut: false, spawnError: null, stdout: '', stderr: '', ...overrides };
}

describe('parseDetResult：滑块识别输出解析', () => {
	it('解析 python 单引号 dict（happy path）', () => {
		expect(parseDetResult("{'target_y': 52, 'target': [10, 20, 30, 40]}")).toEqual({
			target_y: 52,
			target: [10, 20, 30, 40]
		});
	});

	it('兼容 ddddocr 1.5.6 额外输出的 target_x 字段', () => {
		expect(parseDetResult("{'target_x': 0, 'target_y': 52, 'target': [10, 20, 30, 40]}")).toEqual({
			target_y: 52,
			target: [10, 20, 30, 40]
		});
	});

	it('兼容双引号 JSON 与首尾空白/换行', () => {
		expect(parseDetResult('  {"target_y": 7, "target": [1, 2, 3, 4]}\n')).toEqual({
			target_y: 7,
			target: [1, 2, 3, 4]
		});
	});

	it('空输出抛中文错误', () => {
		expect(() => parseDetResult('   \n')).toThrow('模块输出为空');
	});

	it('非 JSON 输出抛错并携带输出片段', () => {
		expect(() => parseDetResult('Traceback: ddddocr failed')).toThrow('无法解析模块输出');
		expect(() => parseDetResult('Traceback: ddddocr failed')).toThrow('Traceback');
	});

	it('字段缺失/类型错误/长度不足时抛契约错误', () => {
		const invalid = [
			"{'target': [1, 2, 3, 4]}",
			"{'target_y': 1}",
			"{'target_y': 'x', 'target': [1, 2, 3, 4]}",
			"{'target_y': 1, 'target': [1, 2, 3]}",
			"{'target_y': 1, 'target': ['a', 2, 3, 4]}",
			"{'target_y': 1, 'target': 'oops'}"
		];
		for (const text of invalid) {
			expect(() => parseDetResult(text), text).toThrow('不符合契约');
		}
	});
});

describe('getOCRFileName：可执行文件名平台解析', () => {
	it('win32 为 ocr.exe', () => {
		expect(getOCRFileName('win32')).toBe('ocr.exe');
	});

	it('linux / darwin 为无后缀 ocr', () => {
		expect(getOCRFileName('linux')).toBe('ocr');
		expect(getOCRFileName('darwin')).toBe('ocr');
	});
});

describe('judgeOcrExecution：成功/失败判定策略', () => {
	it('exit 0 + 非空 stdout → 成功，返回 trim 后结果', () => {
		const result = judgeOcrExecution('识别验证码', execution({ stdout: '  abcd  \n' }));
		expect(result).toEqual({ ok: true, stdout: 'abcd' });
	});

	it('stderr 非空但 exit 0 + stdout 非空 → 仍视为成功（由调用方记日志）', () => {
		const result = judgeOcrExecution(
			'识别验证码',
			execution({ stdout: 'abcd', stderr: 'onnxruntime warning: harmless' })
		);
		expect(result.ok).toBe(true);
	});

	it('exit 0 但 stdout 为空 → 失败', () => {
		const result = judgeOcrExecution('识别验证码', execution({ stdout: '  ' }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.message).toContain('没有输出识别结果');
	});

	it('退出码非 0 → 失败，错误信息含退出码与 stderr 片段', () => {
		const result = judgeOcrExecution('识别验证码', execution({ code: 3, stderr: 'traceback: boom' }));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.message).toContain('退出码 3');
			expect(result.error.message).toContain('traceback: boom');
			expect(result.error.message).toContain('OCR 识别验证码失败');
		}
	});

	it('ENOENT / EACCES 启动失败 → 失败并给出可操作提示', () => {
		const missing = judgeOcrExecution('识别验证码', execution({ code: null, spawnError: 'ENOENT' }));
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.message).toContain('downloads/apps/ocr');

		const denied = judgeOcrExecution('识别验证码', execution({ code: null, spawnError: 'EACCES' }));
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.error.message).toContain('chmod');
	});

	it('超时优先于启动失败判定（兼容 error.code=ETIMEDOUT 的 Node 版本）', () => {
		const result = judgeOcrExecution('滑块识别', execution({ code: null, timedOut: true, spawnError: 'ETIMEDOUT' }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.message).toContain('超时');
	});

	it('超时 → 失败并提示 20 秒超时', () => {
		const result = judgeOcrExecution('滑块识别', execution({ code: null, timedOut: true }));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.message).toContain('超时');
			expect(result.error.message).toContain('20');
		}
	});

	it('失败信息同时携带 stdout 片段', () => {
		const result = judgeOcrExecution('识别验证码', execution({ code: 1, stdout: 'partial output' }));
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.message).toContain('stdout: partial output');
	});
});

describe('snippet：错误信息片段截断', () => {
	it('去除首尾空白并截断超长输出', () => {
		expect(snippet('  hello  ')).toBe('hello');
		const long = 'x'.repeat(600);
		const out = snippet(long);
		expect(out.endsWith('...')).toBe(true);
		expect(out.length).toBeLessThan(long.length);
	});
});

describe.skipIf(process.platform === 'win32')('ocr()/det() 集成：execFile 调用与临时图片清理', () => {
	it('成功识别返回 trim 后 stdout，stderr 非空仅记日志', async () => {
		writeFakeOcr('if [ "$1" = "--ocr" ]; then echo "  captcha-1234  "; echo "onnxruntime warning: harmless" >&2; fi');
		await expect(ocr('dGVzdA==')).resolves.toBe('captcha-1234');
		expect(mocks.logger.warn).toHaveBeenCalled();
	});

	it('滑块识别输出会被解析为对象，且临时图片已清理', async () => {
		writeFakeOcr("echo \"{'target_y': 12, 'target': [1, 2, 3, 4]}\"");
		await expect(det('dGVzdA==', 'dGVzdA==')).resolves.toEqual({ target_y: 12, target: [1, 2, 3, 4] });
		const imgCache = path.join(mocks.downloadFolder, 'apps', 'ocr', 'img_cache');
		expect(fs.readdirSync(imgCache)).toHaveLength(0);
	});

	it('失败时 reject 中文错误（含退出码/stderr），临时图片同样清理', async () => {
		writeFakeOcr('echo "traceback: boom" >&2\nexit 3');
		await expect(ocr('dGVzdA==')).rejects.toThrow(/OCR 识别验证码失败/);
		const imgCache = path.join(mocks.downloadFolder, 'apps', 'ocr', 'img_cache');
		expect(fs.readdirSync(imgCache)).toHaveLength(0);
	});

	it('安装目录含空格时也能正常调用（旧实现 shell 拼串易出错的场景）', async () => {
		mocks.downloadFolder = path.join(workDir, 'data dir with spaces');
		writeFakeOcr('if [ "$1" = "--ocr" ]; then echo "space ok"; fi');
		await expect(ocr('dGVzdA==')).resolves.toBe('space ok');
	});

	it('canOCR：可执行文件存在时返回 true 并补执行位', () => {
		const exe = writeFakeOcr('exit 0');
		fs.chmodSync(exe, 0o644);
		expect(canOCR()).toBe(true);
		expect(fs.statSync(exe).mode & 0o111).toBeTruthy();
	});

	it('canOCR：模块缺失时返回 false', () => {
		expect(canOCR()).toBe(false);
	});
});
