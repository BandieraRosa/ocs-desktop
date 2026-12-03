#!/usr/bin/env bash
# =============================================================================
# OCS 桌面端 OCR 识别模块 — Linux x64 本地可复现打包脚本
#
# 与 .github/workflows/build-ocr.yml 的 ubuntu-22.04 任务对齐（Python 3.10 /
# PyInstaller onedir / --collect-all 参数一致），额外增加滑块验证码冒烟测试。
#
# 产物（全部位于仓库内，不写系统目录）：
#   dist/ocr-pyinstaller/ocr/     PyInstaller onedir（ocr 可执行文件 + _internal/）
#   dist/ocr-linux.zip            zip 根目录平铺 ocr + _internal/（zip -y 保留符号链接）
#   dist/ocr-fixtures/            冒烟测试图与输出日志
#
# 客户端契约（packages/app/src/utils/ocr.ts）：
#   ocr --ocr <png>                        → stdout 输出识别文本
#   ocr --det-target <png> --det-bg <png>  → stdout 输出 python dict 字符串
#       {'target_x': int, 'target_y': int, 'target': [x1, y1, x2, y2]}
#   要求：退出码 0、20s 内完成、成功时 stderr 为空（客户端遇 stderr 非空会 reject）。
#
# 用法：
#   bash packages/ocr-cli/scripts/build-linux.sh           # 复用 .venv-ocr（首次会自动创建）
#   bash packages/ocr-cli/scripts/build-linux.sh --clean   # 删除 .venv-ocr 与旧产物后从零构建
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

VENV="$REPO_ROOT/.venv-ocr"
BUILD_WORK="$REPO_ROOT/build/ocr-pyinstaller"
DIST_ROOT="$REPO_ROOT/dist/ocr-pyinstaller"
ONEDIR="$DIST_ROOT/ocr"
FIXTURES="$REPO_ROOT/dist/ocr-fixtures"
ZIP_PATH="$REPO_ROOT/dist/ocr-linux.zip"
REQUIREMENTS="$SCRIPT_DIR/../requirements-build.txt"

PYTHON_BIN="${PYTHON_BIN:-python3}"
TOTAL_START=$SECONDS

info() { printf '\033[1;34m[ocr-build]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[ocr-build] OK\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ocr-build] WARN\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[ocr-build] ERROR\033[0m %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 0. 参数与基础环境检查
# ---------------------------------------------------------------------------
CLEAN=0
for arg in "$@"; do
  case "$arg" in
    --clean) CLEAN=1 ;;
    -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数: $arg（可用: --clean, --help）" ;;
  esac
done

info "仓库根目录: $REPO_ROOT"
[[ "$(uname -s)" == "Linux" ]] || die "本脚本仅用于 Linux 打包（当前: $(uname -s)）；macOS 请用 CI workflow 的 macos-13 任务"
if [[ "$(uname -m)" != "x86_64" ]]; then
  warn "当前架构 $(uname -m)，产物为 x86_64 依赖的包；仅在 x86_64 Linux 上可复现"
fi
for cmd in "$PYTHON_BIN" zip unzip sha256sum; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令: $cmd（请先安装）"
done

# Python 版本：>= 3.10（CI 固定 3.10），且 < 3.13（ddddocr 1.5.6 声明 Requires-Python <3.13）
PY_VER="$("$PYTHON_BIN" -c 'import sys; print("%d.%d.%d" % sys.version_info[:3])')"
"$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if (3, 10) <= sys.version_info[:2] < (3, 13) else 1)' \
  || die "需要 Python >=3.10 且 <3.13（ddddocr 1.5.6 限制），当前: $PY_VER"
info "Python: $PY_VER ($(command -v "$PYTHON_BIN"))"

if [[ "$CLEAN" == "1" ]]; then
  info "--clean：删除 .venv-ocr / build/ocr-pyinstaller / dist 旧产物"
  rm -rf "$VENV" "$BUILD_WORK" "$DIST_ROOT" "$FIXTURES" "$ZIP_PATH"
fi
mkdir -p "$REPO_ROOT/build" "$REPO_ROOT/dist" "$FIXTURES"

# ---------------------------------------------------------------------------
# 1. 创建/复用虚拟环境并安装固定版本依赖
# ---------------------------------------------------------------------------
if [[ ! -x "$VENV/bin/python" ]]; then
  info "创建虚拟环境: $VENV"
  "$PYTHON_BIN" -m venv "$VENV" || die "python3 -m venv 失败（Ubuntu 需安装 python3-venv）"
else
  info "复用虚拟环境: $VENV"
fi
"$VENV/bin/python" -m pip --version | sed 's/^/    /'

info "安装依赖（--no-cache-dir，按 requirements-build.txt 固定版本）…"
"$VENV/bin/python" -m pip install --no-cache-dir -r "$REQUIREMENTS" \
  || die "pip 安装失败（检查网络/代理，或镜像源是否可访问）"

"$VENV/bin/python" - <<'PY'
from importlib.metadata import version
print('依赖版本:')
for pkg in ('ddddocr', 'onnxruntime', 'opencv-python-headless', 'numpy', 'pyinstaller', 'pillow'):
    print('  %-24s %s' % (pkg, version(pkg)))
PY
ok "依赖安装完成"

# ---------------------------------------------------------------------------
# 2. 生成冒烟测试图（文本验证码 + 滑块背景/拼图）
# ---------------------------------------------------------------------------
info "生成冒烟测试图 → $FIXTURES"
( cd "$REPO_ROOT" && "$VENV/bin/python" packages/ocr-cli/scripts/make_test_captcha.py >/dev/null ) \
  || die "make_test_captcha.py 失败"
mv "$REPO_ROOT/captcha_test.png" "$FIXTURES/captcha_test.png"
"$VENV/bin/python" "$REPO_ROOT/packages/ocr-cli/scripts/make_test_slider.py" --output-dir "$FIXTURES" \
  || die "make_test_slider.py 失败"
ok "测试图已生成"

# ---------------------------------------------------------------------------
# 3. PyInstaller onedir 打包（参数与 CI workflow 一致）
# ---------------------------------------------------------------------------
info "PyInstaller onedir 打包（与 CI 相同参数）…"
rm -rf "$BUILD_WORK" "$DIST_ROOT"
PYINSTALLER_START=$SECONDS
(
  cd "$REPO_ROOT"
  "$VENV/bin/pyinstaller" --onedir --name ocr --noconfirm \
    --specpath "$BUILD_WORK" --workpath "$BUILD_WORK" --distpath "$DIST_ROOT" \
    --collect-all ddddocr --collect-all onnxruntime \
    --collect-all cv2 --collect-all numpy --collect-all PIL \
    packages/ocr-cli/ocr_cli.py
)
PYINSTALLER_SECONDS=$((SECONDS - PYINSTALLER_START))
[[ -x "$ONEDIR/ocr" ]] || die "PyInstaller 未生成可执行文件: $ONEDIR/ocr"
[[ -d "$ONEDIR/_internal" ]] || die "PyInstaller 未生成 _internal 目录: $ONEDIR/_internal"
ok "PyInstaller 完成（耗时 ${PYINSTALLER_SECONDS}s，onedir 大小 $(du -sh "$ONEDIR" | cut -f1)）"

# ---------------------------------------------------------------------------
# 4. 冒烟测试（文本 + 滑块 + 空白 stderr 校验）
# ---------------------------------------------------------------------------
SMOKE_LOG="$FIXTURES/smoke"
mkdir -p "$SMOKE_LOG"

# run_smoke <标签> <可执行文件> <stdout日志> <stderr日志> -- <参数...>
run_smoke() {
  local label="$1" exe="$2" out_file="$3" err_file="$4"; shift 4
  info "冒烟测试 [$label]: $exe $*"

  local start rc
  start=$SECONDS
  set +e
  "$exe" "$@" >"$out_file" 2>"$err_file"
  rc=$?
  set -e
  local elapsed=$((SECONDS - start))
  local err_bytes
  err_bytes=$(wc -c <"$err_file" | tr -d ' ')

  [[ $rc -eq 0 ]] || { cat "$err_file" >&2 || true; die "[$label] 退出码 $rc（期望 0）"; }
  [[ -s "$out_file" ]] || die "[$label] stdout 为空（期望识别结果）"
  [[ $err_bytes -eq 0 ]] || { cat "$err_file" >&2 || true; die "[$label] 成功时 stderr 非空（$err_bytes 字节）——客户端会 reject，需在包装层抑制"; }
  [[ $elapsed -le 20 ]] || die "[$label] 耗时 ${elapsed}s 超过客户端 20s 超时"
  ok "[$label] 通过（退出码 0，stdout 非空，stderr 空，耗时 ~${elapsed}s）：$(head -c 200 "$out_file")"
}

run_smoke "文本验证码" "$ONEDIR/ocr" "$SMOKE_LOG/text.stdout" "$SMOKE_LOG/text.stderr" \
  --ocr "$FIXTURES/captcha_test.png"

run_smoke "滑块验证码" "$ONEDIR/ocr" "$SMOKE_LOG/det.stdout" "$SMOKE_LOG/det.stderr" \
  --det-target "$FIXTURES/slide_target.png" --det-bg "$FIXTURES/slide_bg.png"

# 用与客户端等价的方式校验滑块 dict：JSON.parse(stdout.trim().replace(/'/g, '"'))
"$VENV/bin/python" - "$SMOKE_LOG/det.stdout" <<'PY'
import json
import sys

raw = open(sys.argv[1], 'r', encoding='utf-8').read().strip()
data = json.loads(raw.replace("'", '"'))
target_y = data.get('target_y')
target = data.get('target')
assert isinstance(target_y, int) and not isinstance(target_y, bool), f'target_y 非整数: {target_y!r}'
assert isinstance(target, list) and len(target) == 4, f'target 非四元数组: {target!r}'
assert all(isinstance(v, int) and not isinstance(v, bool) for v in target), f'target 元素非整数: {target!r}'
print(f'    滑块 dict 契约校验通过: target_y={target_y}, target={target}')
PY
ok "滑块 dict 契约校验通过（target_y: int, target: [x1,y1,x2,y2]）"

# ---------------------------------------------------------------------------
# 5. 打包 zip（unix 必须 zip -y 保留 _internal 内符号链接）+ 校验
# ---------------------------------------------------------------------------
info "打包 dist/ocr-linux.zip（zip -y -r ocr _internal）…"
rm -f "$ZIP_PATH"
( cd "$ONEDIR" && zip -y -q -r "$ZIP_PATH" ocr _internal )
[[ -f "$ZIP_PATH" ]] || die "zip 打包失败: $ZIP_PATH"

ZIP_ENTRIES=$(zipinfo -1 "$ZIP_PATH" | wc -l | tr -d ' ')
[[ "$(zipinfo -1 "$ZIP_PATH" | grep -cx 'ocr' || true)" == "1" ]] || die "zip 根目录缺少 ocr 可执行文件"
[[ "$(zipinfo -1 "$ZIP_PATH" | grep -c '^_internal/' || true)" -gt 0 ]] || die "zip 根目录缺少 _internal/"
if zipinfo -1 "$ZIP_PATH" | grep -q '^ocr/'; then die "zip 内出现 ocr/ 子目录前缀（应与 CI 一致平铺 ocr + _internal）"; fi
# 可执行位
zipinfo -l "$ZIP_PATH" ocr | grep -q '^-rwx' || die "zip 内 ocr 缺少可执行位"
# 符号链接保留数量应与 onedir 内一致（zip -y 生效）
SRC_LINKS=$(find "$ONEDIR" -type l | wc -l | tr -d ' ')
ZIP_LINKS=$(zipinfo -l "$ZIP_PATH" | grep -c '^l' || true)
[[ "$ZIP_LINKS" == "$SRC_LINKS" ]] || die "符号链接丢失: onedir=$SRC_LINKS, zip=$ZIP_LINKS（zip -y 未生效）"
ok "zip 结构校验通过（${ZIP_ENTRIES} 个 entry，符号链接 $ZIP_LINKS 个，ocr 可执行位保留）"

# 解压到「路径含空格」的目录再跑一遍，验证解压后可执行（贴近客户端安装目录/缓存路径）
SPACE_DIR="$REPO_ROOT/dist/ocr space test/带空格 安装目录"
rm -rf "$REPO_ROOT/dist/ocr space test"
mkdir -p "$SPACE_DIR"
info "解压到含空格路径冒烟: $SPACE_DIR"
unzip -q "$ZIP_PATH" -d "$SPACE_DIR"
[[ -x "$SPACE_DIR/ocr" ]] || die "解压后 ocr 丢失可执行位"
run_smoke "含空格路径-文本" "$SPACE_DIR/ocr" "$SMOKE_LOG/space-text.stdout" "$SMOKE_LOG/space-text.stderr" \
  --ocr "$FIXTURES/captcha_test.png"
run_smoke "含空格路径-滑块" "$SPACE_DIR/ocr" "$SMOKE_LOG/space-det.stdout" "$SMOKE_LOG/space-det.stderr" \
  --det-target "$FIXTURES/slide_target.png" --det-bg "$FIXTURES/slide_bg.png"
# 模拟客户端 child_process.exec 的带引号 shell 命令串（路径含空格）
info "模拟客户端 shell 命令串（路径含空格）"
sh -c "\"$SPACE_DIR/ocr\" --ocr \"$FIXTURES/captcha_test.png\"" >"$SMOKE_LOG/shell-text.stdout" 2>"$SMOKE_LOG/shell-text.stderr" \
  || die "带引号 shell 命令串执行失败"
[[ -s "$SMOKE_LOG/shell-text.stdout" && ! -s "$SMOKE_LOG/shell-text.stderr" ]] \
  || die "带引号 shell 命令串 stdout 为空或 stderr 非空"
ok "客户端 shell 命令串执行通过: $(cat "$SMOKE_LOG/shell-text.stdout")"
rm -rf "$REPO_ROOT/dist/ocr space test"

# ---------------------------------------------------------------------------
# 6. 输出产物信息与安装提示
# ---------------------------------------------------------------------------
ZIP_SIZE=$(du -h "$ZIP_PATH" | cut -f1)
ZIP_HASH=$(sha256sum "$ZIP_PATH" | cut -d' ' -f1)
ONEDIR_SIZE=$(du -sh "$ONEDIR" | cut -f1)
TOTAL_SECONDS=$((SECONDS - TOTAL_START))

echo
echo "============================================================"
echo " OCR 模块 Linux x64 构建完成"
echo "============================================================"
echo " 可执行目录 : $ONEDIR/ocr"
echo " onedir 大小: $ONEDIR_SIZE"
echo " 发布包     : $ZIP_PATH"
echo " 包大小     : $ZIP_SIZE"
echo " sha256     : $ZIP_HASH"
echo " PyInstaller: ${PYINSTALLER_SECONDS}s / 总耗时: ${TOTAL_SECONDS}s"
echo " 冒烟日志   : $SMOKE_LOG/"
echo "------------------------------------------------------------"
echo " 安装提示（安装后重启 OCS Desktop 生效）："
echo "   Linux 目标目录: <userData>/downloads/apps/ocr/"
echo "     \$XDG_CONFIG_HOME/OCS Desktop/downloads/apps/ocr/  （未设置 XDG_CONFIG_HOME 时为 ~/.config/OCS Desktop/downloads/apps/ocr/）"
echo "   解压: unzip -o \"$ZIP_PATH\" -d \"<上述目录>\""
echo "   或使用本地安装脚本（如已合入）: node scripts/ocr/install.js --source \"$ZIP_PATH\""
echo "   注意: zip 根目录即 ocr + _internal/，不要再套一层 ocr/ 目录"
echo "============================================================"
