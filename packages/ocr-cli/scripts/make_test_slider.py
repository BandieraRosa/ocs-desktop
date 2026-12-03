"""生成滑块验证码冒烟测试图（背景图 + 拼图，供本地/CI 冒烟测试使用）。

ddddocr 契约（1.5.x）：
  slide_match(target_bytes, background_bytes) 期望 target 为带透明通道的拼图 PNG，
  background 为带缺口（黑色剪影）的完整背景图；返回 target 为 [x1, y1, x2, y2]。

本脚本用 Pillow 合成「类易盾」滑块图：
  - slide_bg.png     ：340x212 彩色背景，在缺口位置 (190, 70) 挖出拼图形状黑色剪影
  - slide_target.png ：RGBA 拼图（方形主体 + 右侧半圆凸起，透明背景），内容取自背景同位置
  - 打印期望缺口坐标，便于测试断言（不校验像素级精确，只要 box 左边缘接近期望即可）

用法：
  python make_test_slider.py                 # 输出到当前目录
  python make_test_slider.py --output-dir X  # 输出到指定目录
"""

import argparse
import os
import random

from PIL import Image, ImageDraw, ImageFilter

# 缺口在背景图中的期望位置（拼图主体左上角）与拼图主体尺寸
GAP_X = 190
GAP_Y = 70
BODY_W = 50
BODY_H = 50
KNOB_R = 10
# 拼图包围盒 = 主体 + 右侧凸起
PIECE_W = BODY_W + KNOB_R
PIECE_H = BODY_H
BG_W = 340
BG_H = 212
# 拼图在 target 画布内的透明边距（ddddocr get_target 依赖透明边定位拼图包围盒，四周都必须有）
PAD = 2


def make_piece_mask() -> Image.Image:
    """拼图 alpha 蒙版：方形主体 + 右侧半圆凸起（凸起伸出主体，bbox 右上/右下角为透明）。"""
    mask = Image.new('L', (PIECE_W, PIECE_H), 0)
    draw = ImageDraw.Draw(mask)
    draw.rectangle([0, 0, BODY_W - 1, BODY_H - 1], fill=255)
    cy = BODY_H // 2
    # 半圆凸起：圆心在主体右边缘上，向右伸出 KNOB_R（不超出 bbox）
    draw.ellipse([BODY_W - KNOB_R, cy - KNOB_R, BODY_W + KNOB_R, cy + KNOB_R], fill=255)
    return mask


def make_background() -> Image.Image:
    """合成一张有纹理的彩色背景（低频色块渐变 + 少量柔和形状，整体先模糊再挖洞）。"""
    rng = random.Random(20241207)
    # 8x5 随机色块放大 → 平滑渐变纹理
    small = Image.new('RGB', (8, 5))
    small.putdata([
        (rng.randint(60, 220), rng.randint(60, 220), rng.randint(60, 220))
        for _ in range(8 * 5)
    ])
    bg = small.resize((BG_W, BG_H), Image.BICUBIC)
    draw = ImageDraw.Draw(bg, 'RGBA')
    for _ in range(5):
        x, y = rng.randint(0, BG_W), rng.randint(0, BG_H)
        r = rng.randint(30, 70)
        color = (rng.randint(60, 255), rng.randint(60, 255), rng.randint(60, 255), 110)
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
    for _ in range(4):
        x1, y1 = rng.randint(0, BG_W), rng.randint(0, BG_H)
        x2, y2 = rng.randint(0, BG_W), rng.randint(0, BG_H)
        color = (rng.randint(60, 255), rng.randint(60, 255), rng.randint(60, 255), 90)
        draw.line([x1, y1, x2, y2], fill=color, width=3)
    # 模糊掉零碎高频边缘，让缺口剪影成为最显著的边缘（更接近真实照片背景）
    return bg.filter(ImageFilter.GaussianBlur(1.2))


def main():
    parser = argparse.ArgumentParser(description='生成滑块验证码冒烟测试图（slide_bg.png + slide_target.png）')
    parser.add_argument('--output-dir', default='.', help='输出目录（默认当前目录）')
    args = parser.parse_args()
    out_dir = os.path.abspath(args.output_dir)
    os.makedirs(out_dir, exist_ok=True)

    bg = make_background()
    mask = make_piece_mask()

    # 拼图：从背景原图缺口位置抠出内容，贴到带透明边距的画布上（RGBA，透明处 alpha=0）
    content = bg.crop((GAP_X, GAP_Y, GAP_X + PIECE_W, GAP_Y + PIECE_H))
    canvas = Image.new('RGBA', (PIECE_W + PAD * 2, PIECE_H + PAD * 2), (0, 0, 0, 0))
    canvas.paste(content, (PAD, PAD), mask)
    alpha = Image.new('L', canvas.size, 0)
    alpha.paste(mask, (PAD, PAD))
    canvas.putalpha(alpha)

    # 背景挖洞：拼图蒙版位置涂成黑色剪影（真实滑块验证码的缺口样式）
    hole = Image.new('RGB', (PIECE_W, PIECE_H), (16, 16, 16))
    bg.paste(hole, (GAP_X, GAP_Y), mask)

    bg_path = os.path.join(out_dir, 'slide_bg.png')
    target_path = os.path.join(out_dir, 'slide_target.png')
    bg.save(bg_path)
    canvas.save(target_path)

    print(f'slide_bg.png 已生成: {bg_path}')
    print(f'slide_target.png 已生成: {target_path}')
    print(f'期望缺口 box（背景自然像素）: [{GAP_X}, {GAP_Y}, {GAP_X + PIECE_W}, {GAP_Y + PIECE_H}]')
    print(f'拼图包围盒: {PIECE_W}x{PIECE_H}')


if __name__ == '__main__':
    main()
