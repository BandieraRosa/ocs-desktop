/**
 * OCR 识别模块本地安装脚本（独立于构建链，手动运行；仅使用 Node 内置模块）。
 *
 * 背景：Linux 暂无官方 CDN 发布产物（远端 ocs-app-infos-v2.json 未给 OCR 配置 linux url），
 * 应用中心会显示「暂不支持当前系统」。Linux 用户当前只能本地构建 + 本脚本安装：
 *   1. node scripts/ocr/install.js --dry-run   # 查看安装计划
 *   2. node scripts/ocr/install.js             # 安装到 OCS Desktop 数据目录
 * 安装完成后需重启 OCS Desktop 生效。
 *
 * 用法：
 *   node scripts/ocr/install.js [--source <产物目录 | zip>] [--app-data <数据目录>] [--uninstall] [--dry-run]
 *
 * 参数说明：
 *   --source    模块产物来源，支持：
 *                 - PyInstaller onedir 目录（含 ocr 与 _internal，如 dist/ocr-pyinstaller/ocr）
 *                 - zip 包（如 dist/ocr-linux.zip，解压依赖系统 unzip）
 *               默认依次探测 dist/ocr-pyinstaller/ocr、dist/ocr-linux.zip
 *   --app-data  指定 OCS Desktop 数据目录（测试/自定义安装位置用；默认按平台推导）
 *   --uninstall 卸载：仅删除 <app-data>/downloads/apps/ocr 目录
 *   --dry-run   只打印安装计划，不落盘
 *
 * 安装目标：<app-data>/downloads/apps/ocr/（与资源中心下载解压路径一致，
 * 安装后设置 → 应用中心显示已安装，canOCR()/POST /ocr 即可使用）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** 仓库根目录（本脚本位于 scripts/ocr/ 下） */
const REPO_ROOT = path.resolve(__dirname, '../..');

/** 模块在资源目录下的文件夹名（与 utils/ocr.ts、resources.loader.ts 约定一致） */
const MODULE_FOLDER = 'ocr';

/** 默认构建产物候选（按优先级探测；由 packages/ocr-cli/scripts/build-linux.sh 产出） */
const DEFAULT_SOURCES = [path.join(REPO_ROOT, 'dist/ocr-pyinstaller/ocr'), path.join(REPO_ROOT, 'dist/ocr-linux.zip')];

/** 当前平台可执行文件名（与 packages/app/src/utils/ocr.ts 的 getOCRFileName 保持一致） */
const EXE_NAME = process.platform === 'win32' ? 'ocr.exe' : 'ocr';

/** 其他平台可执行文件名：用于识别错装包并给出明确报错 */
const OTHER_EXE_NAME = process.platform === 'win32' ? 'ocr' : 'ocr.exe';

const USAGE = [
	'用法：node scripts/ocr/install.js [选项]',
	'',
	'选项：',
	'  --source <目录 | zip>  模块产物来源（默认探测 dist/ocr-pyinstaller/ocr、dist/ocr-linux.zip）',
	'  --app-data <目录>      OCS Desktop 数据目录（默认按平台推导）',
	'  --uninstall            卸载 OCR 识别模块（仅删除 <数据目录>/downloads/apps/ocr）',
	'  --dry-run              只打印安装计划，不落盘',
	'  -h, --help             显示本帮助'
].join('\n');

/** 脚本级致命错误统一抛出，由 main().catch 打印并置退出码 1 */
function fail(message) {
	throw new Error(message);
}

function parseArgs(argv) {
	const options = { source: '', appData: '', uninstall: false, dryRun: false, help: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--source' || arg === '--app-data') {
			const value = argv[++i];
			if (!value || value.startsWith('--')) {
				fail(arg + ' 需要一个路径参数');
			}
			if (arg === '--source') {
				options.source = value;
			} else {
				options.appData = value;
			}
		} else if (arg === '--uninstall') {
			options.uninstall = true;
		} else if (arg === '--dry-run') {
			options.dryRun = true;
		} else if (arg === '-h' || arg === '--help') {
			options.help = true;
		} else {
			fail('未知参数：' + arg + '\n\n' + USAGE);
		}
	}
	return options;
}

/**
 * 推导 OCS Desktop 数据目录（= Electron app.getPath('userData')）。
 * 应用启动时 app.setName('OCS Desktop')（packages/app/index.ts），各平台默认位置：
 *   linux   $XDG_CONFIG_HOME/OCS Desktop（未设置时 ~/.config/OCS Desktop）
 *   darwin  ~/Library/Application Support/OCS Desktop
 *   win32   %APPDATA%/OCS Desktop
 */
function resolveAppData(explicit) {
	if (explicit) {
		const dir = path.resolve(explicit);
		// 允许测试用假数据目录：缺 config.json 仅警告不阻断
		if (!fs.existsSync(path.join(dir, 'config.json'))) {
			console.warn('[警告] ' + dir + ' 下未找到 config.json，请确认这是 OCS Desktop 数据目录');
		}
		return dir;
	}
	const home = os.homedir();
	if (process.platform === 'linux') {
		const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
		return path.join(configHome, 'OCS Desktop');
	}
	if (process.platform === 'darwin') {
		return path.join(home, 'Library', 'Application Support', 'OCS Desktop');
	}
	if (process.platform === 'win32') {
		const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
		return path.join(appData, 'OCS Desktop');
	}
	fail('暂不支持当前系统（' + process.platform + '），请用 --app-data 显式指定 OCS Desktop 数据目录');
}

/** 模块安装目录：<app-data>/downloads/apps/ocr */
function getDestination(appData) {
	return path.join(path.resolve(appData), 'downloads', 'apps', MODULE_FOLDER);
}

/**
 * 路径守卫：安装/卸载只允许操作 <app-data>/downloads/apps/ocr 这一层。
 * 防止 --app-data 传错（如 / 或家目录本身）导致删除/覆盖系统目录。
 */
function assertSafeDestination(appData, destination) {
	const resolvedAppData = path.resolve(appData);
	const expected = path.join(resolvedAppData, 'downloads', 'apps', MODULE_FOLDER);
	if (path.resolve(destination) !== expected) {
		fail('拒绝操作不安全的模块目录：' + destination + '（期望 ' + expected + '）');
	}
	if (resolvedAppData === path.parse(resolvedAppData).root) {
		fail('拒绝操作：--app-data 不能是文件系统根目录（' + resolvedAppData + '）');
	}
	return expected;
}

/** 解析产物来源：显式 --source 优先，否则按默认候选探测 */
function resolveSource(explicit) {
	if (explicit) {
		const source = path.resolve(explicit);
		if (!fs.existsSync(source)) {
			fail('--source 指定的路径不存在：' + source);
		}
		return source;
	}
	for (const candidate of DEFAULT_SOURCES) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	fail(
		'未找到 OCR 模块构建产物，默认探测：\n  - ' +
			DEFAULT_SOURCES.join('\n  - ') +
			'\n请先运行 bash packages/ocr-cli/scripts/build-linux.sh（或 pnpm ocr:build:linux）构建，' +
			'或用 --source 指定产物路径'
	);
}

/** 是否为 zip 产物 */
function isZipSource(source) {
	return source.toLowerCase().endsWith('.zip');
}

/**
 * 在产物目录中定位模块根（即可执行文件所在层）。
 * 兼容传入 onedir 根目录（dist/ocr-pyinstaller/ocr）与其父目录（dist/ocr-pyinstaller）。
 */
function findModuleRoot(dir) {
	if (!fs.statSync(dir).isDirectory()) {
		fail('--source 需要是产物目录或 zip 包，而不是文件：' + dir + '（可执行文件应位于目录内）');
	}
	// 目录层级判定：传入 onedir 根（basename=ocr）时只认该目录；传入其父目录时才向下找 ocr 子目录。
	// ⚠️ 必须用 isFile 判定：父目录下的 <parent>/ocr 是 onedir 目录，existsSync 为 true 但不是可执行文件，
	// 误判会把父目录当模块根，复制后 apps/ocr/ocr 变成目录、安装出坏包。
	const candidates = path.basename(dir) === MODULE_FOLDER ? [dir] : [path.join(dir, MODULE_FOLDER), dir];
	const isExeFile = (exePath) => fs.existsSync(exePath) && fs.statSync(exePath).isFile();
	for (const candidate of candidates) {
		if (isExeFile(path.join(candidate, EXE_NAME))) {
			return candidate;
		}
	}
	// 错装包识别：目录里只有其他平台可执行文件时给出明确原因（与 canOCR 的自动清理策略对应）
	for (const candidate of candidates) {
		if (isExeFile(path.join(candidate, OTHER_EXE_NAME))) {
			fail('检测到其他平台的 OCR 包（只有 ' + OTHER_EXE_NAME + '，当前平台需要 ' + EXE_NAME + '）：' + candidate);
		}
	}
	fail('目录中未找到 OCR 可执行文件 ' + EXE_NAME + '：' + dir);
}

/**
 * 调用系统 unzip 解压。
 * ⚠️ zip 必须用 zip -y 打包（保留符号链接与权限位），否则 _internal 内 .so 软链会变成文本占位文件。
 */
function extractZip(zipPath, destination) {
	fs.mkdirSync(destination, { recursive: true });
	try {
		execFileSync('unzip', ['-o', '-q', zipPath, '-d', destination], { stdio: 'pipe' });
	} catch (error) {
		if (error.code === 'ENOENT') {
			fail(
				'未找到系统 unzip 命令，请先安装 unzip（如 sudo apt install unzip），' +
					'或手动解压后用 --source 指定解压后的目录'
			);
		}
		const stderr = error.stderr ? error.stderr.toString() : error.message;
		fail('解压失败（' + zipPath + '）：' + stderr);
	}
}

/** 复制目录产物到暂存目录（保留符号链接；暂存目录与目标同一文件系统，保证 rename 原子换入） */
function copyModule(moduleRoot, stagingDir) {
	fs.cpSync(moduleRoot, stagingDir, { recursive: true, verbatimSymlinks: true });
}

/** 暂存目录收尾：补 unix 执行位 + 校验可执行文件存在 + onedir 结构提示 */
function finalizeStaging(stagingDir) {
	const exePath = path.join(stagingDir, EXE_NAME);
	if (!fs.existsSync(exePath)) {
		fail('产物缺少可执行文件 ' + EXE_NAME + '：' + stagingDir);
	}
	if (process.platform !== 'win32') {
		fs.chmodSync(exePath, 0o755);
	}
	// PyInstaller onedir 产物依赖 _internal 目录；onefile 产物没有该目录，仅提示不阻断
	if (!fs.existsSync(path.join(stagingDir, '_internal'))) {
		console.warn('[警告] 产物中未找到 _internal 目录；若为 PyInstaller onedir 产物，模块可能无法运行');
	}
}

/** 准备暂存目录（zip 解压 / 目录复制 → 定位模块根 → 补权限与校验） */
function prepareStaging(source, stagingDir) {
	if (isZipSource(source)) {
		extractZip(source, stagingDir);
	} else {
		copyModule(findModuleRoot(source), stagingDir);
	}
	const stagedRoot = findModuleRoot(stagingDir);
	if (stagedRoot !== stagingDir) {
		fail('产物结构不符合契约：可执行文件应位于产物根目录（实际在 ' + stagedRoot + '）');
	}
	finalizeStaging(stagingDir);
}

/** 安装后校验：可执行文件存在、非空、unix 下有执行位 */
function verifyModule(destination) {
	const exePath = path.join(destination, EXE_NAME);
	if (!fs.existsSync(exePath)) {
		fail('安装校验失败：缺少可执行文件 ' + exePath);
	}
	const stat = fs.statSync(exePath);
	if (!stat.isFile() || stat.size === 0) {
		fail('安装校验失败：可执行文件为空或类型错误 ' + exePath);
	}
	if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
		fail('安装校验失败：可执行文件没有执行权限 ' + exePath);
	}
	return { exePath: exePath, size: stat.size };
}

/**
 * 原子安装：
 * 复制到同文件系统的暂存目录 → 提交前校验暂存产物（坏包不会替换现有版本）
 * → 旧版本改名备份 → rename 暂存目录换入 → 提交后再校验 → 清理备份；
 * 换入或校验失败都会回滚旧版本，避免用户既没有旧版也没有新版。
 */
function install(source, destination, dryRun) {
	const destinationParent = path.dirname(destination);
	const stagingDir = destination + '.staging-' + process.pid + '-' + Date.now();
	const backupDir = destination + '.old-' + process.pid + '-' + Date.now();

	if (dryRun) {
		const layout = isZipSource(source) ? '（zip，依赖系统 unzip 解压）' : '（模块根：' + findModuleRoot(source) + '）';
		console.log('');
		console.log('[dry-run] 安装计划（不落盘）：');
		console.log('  来源：' + source + layout);
		console.log('  目标：' + destination);
		console.log(
			'  步骤：复制到暂存目录 → chmod 755 ' + EXE_NAME + ' → 校验暂存产物 → 原子替换 → 提交后校验 → 清理旧版本'
		);
		console.log('  完成后需重启 OCS Desktop 生效');
		return null;
	}

	fs.mkdirSync(destinationParent, { recursive: true });
	let backupMoved = false;
	let committed = false;
	try {
		prepareStaging(source, stagingDir);
		// 提交前先校验暂存产物：坏包在替换前就失败，旧版本完全不受影响
		verifyModule(stagingDir);
		// 旧版本先改名让出目标路径（unix 下 rename 覆盖非空目录会失败）
		if (fs.existsSync(destination)) {
			fs.renameSync(destination, backupDir);
			backupMoved = true;
		}
		fs.renameSync(stagingDir, destination);
		committed = true;
		// 提交后再校验一次，失败同样回滚（不能只信 rename 本身）
		const verified = verifyModule(destination);
		// 校验通过后才清理旧版本备份；清理失败仅告警，不回滚已成功的新版本
		try {
			fs.rmSync(backupDir, { recursive: true, force: true });
		} catch (cleanupError) {
			console.warn('清理旧版本备份失败：' + cleanupError.message + '，可手动删除：' + backupDir);
		}
		return verified;
	} catch (error) {
		// 失败回滚：清理暂存目录/坏包，并把旧版本恢复回目标路径
		fs.rmSync(stagingDir, { recursive: true, force: true });
		if (committed) {
			fs.rmSync(destination, { recursive: true, force: true });
		}
		if (backupMoved) {
			try {
				fs.renameSync(backupDir, destination);
			} catch (rollbackError) {
				console.error('回滚旧版本失败：' + rollbackError.message + '，旧版本暂存于：' + backupDir);
			}
		}
		throw error;
	}
}

/** 卸载：仅删除模块目录，不影响其他下载资源 */
function uninstall(destination, dryRun) {
	if (!fs.existsSync(destination)) {
		console.log('未安装 OCR 识别模块，无需卸载：' + destination);
		return;
	}
	if (dryRun) {
		console.log('[dry-run] 将删除：' + destination);
		console.log('  （仅删除该模块目录，不影响其他下载资源）');
		return;
	}
	fs.rmSync(destination, { recursive: true, force: true });
	console.log('已卸载 OCR 识别模块：' + destination);
	console.log('重启 OCS Desktop 后生效');
}

function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(USAGE);
		return;
	}
	const appData = resolveAppData(options.appData);
	const destination = assertSafeDestination(appData, getDestination(appData));

	console.log('OCR 识别模块本地安装脚本');
	console.log('  平台：' + process.platform);
	console.log('  OCS Desktop 数据目录：' + appData);
	console.log('  模块安装目录：' + destination);

	if (options.uninstall) {
		uninstall(destination, options.dryRun);
		return;
	}

	const source = resolveSource(options.source);
	console.log('  产物来源：' + source);
	const verified = install(source, destination, options.dryRun);
	if (!verified) {
		return;
	}
	console.log('');
	console.log('已安装 OCR 识别模块');
	console.log(
		'  可执行文件：' + verified.exePath + '（' + Math.max(1, Math.round(verified.size / 1024)) + ' KB，权限 755）'
	);
	console.log('  校验：通过');
	console.log('重启 OCS Desktop 后生效');
}

// 主流程全同步（复制/解压/rename），抛错统一在这里兜底打印并置退出码 1
try {
	main();
} catch (error) {
	console.error('OCR 模块安装失败：' + (error && error.message ? error.message : String(error)));
	process.exit(1);
}
