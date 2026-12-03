# OCR 验证码识别模块（含 Linux 本地构建 / 安装）

> 相关文件：
> 客户端调用：`packages/app/src/utils/ocr.ts` ｜ 单测：`packages/app/tests/ocr.test.ts`
> 本地安装脚本：`scripts/ocr/install.js` ｜ CI 打包：`.github/workflows/build-ocr.yml`
> Python CLI：`packages/ocr-cli/ocr_cli.py` ｜ Linux 构建脚本：`packages/ocr-cli/scripts/build-linux.sh`

## 1. 模块契约（CLI）

OCR 模块是 ddddocr 的 PyInstaller 包装，客户端通过子进程调用可执行文件，stdout 是唯一结果通道。

| 能力           | 调用参数                                      | stdout             | 成功条件                         |
| -------------- | --------------------------------------------- | ------------------ | -------------------------------- |
| 文字验证码识别 | `--ocr <图片路径>`                            | 识别文本（单行）   | 退出码 0 且 `stdout.trim()` 非空 |
| 滑块验证码识别 | `--det-target <拼图.png> --det-bg <背景.png>` | Python dict 字符串 | 退出码 0 且可解析出契约字段      |

约定：

- 调用超时 **20 秒**（`OCR_TIMEOUT_MS`），超时子进程被杀死并按失败处理。
- **stderr 非空不再视为失败**：Linux 下 PyInstaller / onnxruntime 可能输出无害告警，客户端仅记录 `warn` 日志；
  失败判定只看启动失败 / 超时 / 退出码非 0 / stdout 为空（`judgeOcrExecution`）。
- 失败信息：中文主消息 + 退出码或超时原因 + stderr/stdout 片段（≤500 字符），经 `/ocr` 路由的 `error` 字段返回。
- 客户端使用 `execFile(可执行文件, 参数数组)` 调用，不经过 shell，路径含空格或特殊字符无需手写引号转义。
- 滑块结果解析（`parseDetResult`）：`stdout.trim().replace(/'/g, '"')` 后 `JSON.parse`，再校验 `target_y` 为数字、
  `target` 为长度 4 的数字数组；多余字段忽略。
- 固定依赖版本：**`ddddocr==1.5.6`**。该版本 `slide_match` 输出：
  `{'target_x': int, 'target_y': int, 'target': [x1, y1, x2, y2]}`。
  - `target_y`：拼图在 target 画布内的**上边距**（不是滑块高度，旧版注释有误）；
  - `target`：拼图在**背景图中的自然像素 bbox**（x1, y1, x2, y2）；
  - 升级 ddddocr 版本必须重新核对 `target` 长度与字段类型，并回归 `packages/app/tests/ocr.test.ts`。

## 2. 客户端集成

### 2.1 安装位置与可执行文件名

- 模块目录：`<downloadFolder>/apps/ocr/`；`downloadFolder = <userData>/downloads`（见 `packages/app/src/store.ts`）。
- 可执行文件名：win32 为 `ocr.exe`，Linux / macOS 为 `ocr`（`getOCRFileName`）。
- 各平台默认 `<userData>`（Electron `app.getPath('userData')`）：

| 平台    | 默认数据目录                                                     |
| ------- | ---------------------------------------------------------------- |
| Linux   | `$XDG_CONFIG_HOME/OCS Desktop`，未设置时 `~/.config/OCS Desktop` |
| macOS   | `~/Library/Application Support/OCS Desktop`                      |
| Windows | `%APPDATA%/OCS Desktop`                                          |

> 应用启动时执行 `app.setName('OCS Desktop')`（`packages/app/index.ts`），因此数据目录名固定为 `OCS Desktop`。

### 2.2 canOCR()

`canOCR()` 判断当前系统是否已安装可用的 OCR 模块：

1. 检查 `<模块目录>/<平台可执行文件名>` 是否存在；不存在返回 `false`。
2. 非 win32 平台发现只有 `ocr.exe`（错装的其他平台包）时，自动清理整个模块目录，
   避免资源中心把不可运行的包误显示为「已安装」。
3. 非 win32 平台对可执行文件补一次 `chmod 755`（资源中心解压可能丢失 unix 执行位，避免调用时报 EACCES）。

### 2.3 /ocr HTTP 路由

`POST http://127.0.0.1:15319/ocr`（仅绑定回环地址，见 `packages/app/src/tasks/startup.server.ts`）。
消费方为 worker 中的自动化脚本（worker 是 electron-free 纯 Node 进程，无法直接 `import utils/ocr`，故走 HTTP）。

| 请求体                                               | 响应                                                                        |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `{ "image": "<base64>" }`                            | `{ "canOCR": true, "code": "识别文本" }`                                    |
| `{ "det_target": "<base64>", "det_bg": "<base64>" }` | `{ "canOCR": true, "det": { "target_y": 52, "target": [x1, y1, x2, y2] } }` |
| 参数缺失                                             | `{ "error": "参数缺失!" }`                                                  |
| 执行失败                                             | `{ "canOCR": true, "error": "<中文错误，含 stderr/stdout 片段>" }`          |
| 未安装模块                                           | `{ "canOCR": false }`                                                       |

### 2.4 日志

`Logger('ocr')` 写入 `<userData>/logs/<YYYY-MM-DD>/ocr.log`：使用 `log` 记录每次调用参数，
成功但 stderr 非空记 `warn`（附 stderr 片段），失败记 `error`（含退出码 / 超时 / 输出快照）。

## 3. Linux 支持现状（v3.12.0）

- `.github/workflows/build-ocr.yml` 已包含三平台矩阵：`windows-latest`（win32）、`macos-13`（darwin Intel）、
  **`ubuntu-22.04`（linux，glibc 2.35）**，产物为 `ocr-<platform>.zip`；unix 平台用 `zip -y` 打包以保留 `_internal` 内符号链接。
- 远端 `https://cdn.ocsjs.com/api/ocs-app-infos-v2.json` 的 `ocr` 资源目前只有默认 `url`（win32 包）与
  `platforms: [{ "platform": "darwin", ... }]`，**没有 linux 条目**。
- 渲染层判定（`packages/web/src/utils/ocr.ts` 的 `isOcrSupported`）：非 win32 平台必须在 `platforms` 中有匹配条目，
  否则应用中心显示「暂不支持当前系统」；`resources.loader.ts` 也不会回退下载 win32 包。
- 因此：**当前 Linux 无法通过应用中心安装**。Linux 使用路径 = 本地构建（§4）+ 本地安装（§5）；
  客户端代码已按 §1 契约加固，产物就绪并安装后 `canOCR()` / `POST /ocr` 即可正常工作。

## 4. 本地构建（Linux）

前置：Python 3.10、`zip` / `unzip`、可联网（pip）。
构建机建议 **Ubuntu 22.04（glibc 2.35）**，与 CI 一致；不要在 24.04 等新 glibc 系统构建，否则产物在老发行版上无法运行。

```bash
pnpm ocr:build:linux
# 等价于
bash packages/ocr-cli/scripts/build-linux.sh
```

产物：

- `dist/ocr-pyinstaller/ocr/`：PyInstaller onedir 产物（`ocr` + `_internal/`），可直接用安装脚本安装；
- `dist/ocr-linux.zip`：发布用压缩包（`zip -y` 保留符号链接）。若软链丢失，解压出的 `.so` 会变成文本占位文件，模块无法运行。

依赖固定 `ddddocr==1.5.6`；构建脚本会创建 / 复用 `.venv-ocr/`（已 gitignore），首次安装依赖较慢。

## 5. 本地安装

### 5.1 安装脚本（推荐）

```bash
node scripts/ocr/install.js --dry-run      # 只打印安装计划，不落盘
node scripts/ocr/install.js                # 默认探测 dist/ocr-pyinstaller/ocr → dist/ocr-linux.zip
node scripts/ocr/install.js --source dist/ocr-linux.zip
node scripts/ocr/install.js --source dist/ocr-pyinstaller/ocr --app-data "/tmp/fake app data"
node scripts/ocr/install.js --uninstall    # 卸载：仅删除 <app-data>/downloads/apps/ocr
```

| 参数                     | 说明                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `--source <目录 \| zip>` | 产物来源；目录支持 onedir 根目录或其父目录；zip 解压依赖系统 `unzip`；缺省按默认候选探测 |
| `--app-data <目录>`      | OCS Desktop 数据目录；缺省按平台推导（§2.1）；无 `config.json` 仅警告，便于测试          |
| `--uninstall`            | 卸载，仅删除 `<app-data>/downloads/apps/ocr`                                             |
| `--dry-run`              | 只打印安装计划，不创建 / 删除任何文件                                                    |
| `-h, --help`             | 显示帮助                                                                                 |

脚本行为：

1. 解析数据目录与来源（目录支持 onedir 根目录 `.../ocr` 或其父目录；以「可执行文件是否为**文件**」判定模块根，父目录下同名 `ocr` 目录不会被误判；当前平台可执行文件名必须匹配，否则明确报错，防止错装异平台包）；
2. 复制 / 解压到**同一文件系统的暂存目录** → `chmod 755 ocr` → **提交前校验**暂存产物（存在 / 非空 / unix 执行位），坏包在替换前即失败，现有版本不受影响；
3. 旧版本改名备份 → `rename` 原子换入 → **提交后再校验** → 清理备份；换入或校验失败自动回滚旧版本（清理备份失败仅告警，不回滚已成功的新版本）；
4. 成功提示「重启 OCS Desktop 后生效」。

安全：`--uninstall` 只删除 `<app-data>/downloads/apps/ocr`，路径守卫拒绝文件系统根目录等不安全目标。

### 5.2 手动安装（不使用脚本时）

```bash
APP_DATA="${XDG_CONFIG_HOME:-$HOME/.config}/OCS Desktop"
mkdir -p "$APP_DATA/downloads/apps"
unzip -o dist/ocr-linux.zip -d "$APP_DATA/downloads/apps/ocr"
chmod 755 "$APP_DATA/downloads/apps/ocr/ocr"
```

完成后重启 OCS Desktop。

## 6. 维护者发布清单（让 Linux 应用中心开放安装）

> 只改客户端代码不会让 Linux 应用中心出现安装入口，必须发布 CDN 资源并更新 infos。

1. 打 Release：GitHub Actions → `build-ocr-module` → Run workflow（tag 默认 `ocr-latest`，重复执行覆盖附件）。
2. 确认 Release 附件：`ocr-win32.zip`、`ocr-darwin.zip`、`ocr-linux.zip`、`SHA256SUMS.txt`。
3. 上传产物到 CDN（与现有 ocr / darwin 资源同域，如 `cdn.ocsjs.com/app/download/extensions/`），或直接使用 Release 固定地址。
4. 更新 `https://cdn.ocsjs.com/api/ocs-app-infos-v2.json` 的 `resourceGroups[apps].files[id=ocr]`：
   - `url`：win32 默认包地址（客户端 win32 平台直接使用该字段）；
   - `platforms`：为 darwin / linux 增加显式条目（客户端非 win32 **不回退默认 url**）。

```json
{
	"id": "ocr",
	"name": "OCR验证码识别模块",
	"url": "https://cdn.ocsjs.com/app/download/ocr-win32.zip",
	"platforms": [
		{ "platform": "darwin", "url": "https://cdn.ocsjs.com/app/download/extensions/ocr-darwin.zip" },
		{ "platform": "linux", "url": "https://cdn.ocsjs.com/app/download/extensions/ocr-linux.zip" }
	]
}
```

5. 逐平台验证：应用中心安装 → 重启 → `canOCR()` 为 `true` → `POST /ocr` 返回识别结果；
   Linux 额外确认 `<数据目录>/downloads/apps/ocr/ocr --ocr <图片>` 可直接运行、stderr 为空、耗时 < 20s。
6. 回滚：删除对应 `platforms` 条目即可让应用中心回到「暂不支持当前系统」。

## 7. 故障排查

| 现象                                                     | 原因                                                                                                                                                    | 处理                                                                                                               |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 应用中心显示「暂不支持当前系统」                         | 远端 infos 无 linux `platforms` 条目                                                                                                                    | 按 §5 本地安装，或按 §6 发布 CDN 资源                                                                              |
| `canOCR()` 为 `false`                                    | 模块目录不存在 / 可执行文件名不匹配（如 Linux 下只有 `ocr.exe`）                                                                                        | 用安装脚本重装；确认 `<数据目录>/downloads/apps/ocr/ocr` 存在                                                      |
| 调用报 EACCES                                            | 解压 / 拷贝丢失 unix 执行位                                                                                                                             | `canOCR()` 会自动补 `chmod 755`；也可手动 `chmod 755 ocr` 或用安装脚本重装                                         |
| 运行成功但 stderr 有输出                                 | Linux 下 PyInstaller / onnxruntime 的无害告警                                                                                                           | v3.12.0 起不再判失败，仅记录 `warn` 日志；无需处理                                                                 |
| 退出码非 0 / 输出为空                                    | 缺 `_internal/`（onedir 未完整复制）、glibc 版本不匹配、依赖缺失                                                                                        | 查看 `/ocr` 响应或日志中的 stderr/stdout 片段；`ldd <模块目录>/ocr` 检查动态库；用 Ubuntu 22.04 重新构建并完整安装 |
| 安装后仍检测不到                                         | 进程内有模块状态缓存 / 文件未及时可访问                                                                                                                 | 重启 OCS Desktop（安装脚本成功提示同款说明）                                                                       |
| 旧版（≤ v3.9.1）已安装模块仍报 `Command failed` / ENOENT | 旧实现用 `"." + 绝对路径` 拼命令串，依赖主进程 cwd；Linux 从桌面入口启动时 cwd=`$HOME`，`./home/...` 无法解析（macOS Finder 启动 cwd=`/` 故历史未暴露） | 升级到本版本（已改 `execFile` + 绝对路径）；旧版可临时 `cd / && '/opt/OCS Desktop/ocs-desktop'` 启动规避           |
| 残留其他平台包（Linux 下只有一个 `ocr.exe`）             | 历史版本回退下载了 win32 包                                                                                                                             | `canOCR()` 会自动清理模块目录；手动重装当前平台产物                                                                |
| 滑块识别解析失败（不符合契约）                           | ddddocr 版本/输出结构变化，或 `target` 非 4 长度                                                                                                        | 固定 `ddddocr==1.5.6` 重新构建；检查 stdout 实际内容并回归 `tests/ocr.test.ts`                                     |
| zip 解压后 .so 是文本 / 模块无法启动                     | 打包时未用 `zip -y`，符号链接丢失                                                                                                                       | 重新用 `zip -y` 打包（§4），不要手工重排 `_internal`                                                               |

## 8. 相关命令

```bash
pnpm --filter @ocs-desktop/app test        # vitest：含 tests/ocr.test.ts（解析/平台名/成功失败策略/execFile 集成）
pnpm --filter @ocs-desktop/app exec tsc --noEmit   # 主进程类型检查
node scripts/ocr/install.js --dry-run     # 安装计划（不落盘）
node scripts/ocr/install.js --uninstall   # 卸载模块
```

## 9. 测试覆盖（packages/app/tests/ocr.test.ts）

- `parseDetResult`：python 单引号 dict / 双引号 JSON / 额外 `target_x` 字段 / 空输出 / 非 JSON / 字段缺失与类型错误；
- `getOCRFileName`：win32 → `ocr.exe`，linux / darwin → `ocr`；
- `judgeOcrExecution`：exit 0 + 非空 stdout 成功、stderr 容忍、空 stdout 失败、非 0 退出码、ENOENT / EACCES 提示、20s 超时、失败信息含输出片段；
- `ocr()` / `det()` 集成（非 win32）：execFile 真实调用伪造模块，验证返回 trim 结果、滑块解析、失败 reject、临时图片清理、路径含空格、`canOCR()` chmod。
