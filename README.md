# PNG Squeeze — make.fun 悬赏作品

![make.fun badge](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![rank badge](https://make.fun/badge/png-squeeze-01-run-20261127/783283/make-fun-png-squeeze/rank.svg)
![reward badge](https://make.fun/badge/png-squeeze-01-run-20261127/783283/make-fun-png-squeeze/reward.svg)

Bounty: [Squeeze screenshots into the smallest PNG on make.fun](https://make.fun/bounty/png-squeeze-01-run-20261127)

悬赏：`png-squeeze-01-run-20261127`（$100，截止 2026-11-29 13:00 CST）。
程序：`bot/main.ts`（纯 JavaScript，Node 22 可直接运行，仅用 Node 标准库 `fs`、`path`、`zlib`；
仓库根目录的 `main.ts` 是同一文件的副本，供按“main.ts 在仓库根目录”布局提交时使用）。

## 做法

对每张 1280×720 RGBA 截图：

1. **自研解码**：解析输入 PNG（存储式 zlib、每行未滤波、颜色类型 6），解出 RGBA 像素。
2. **按图选最省的表示**（全部无损、像素精确，包括全透明像素的颜色）：
   - 灰度且不透明 → 颜色类型 0（每像素 1 字节）；
   - 不同 RGBA 颜色 ≤ 256 → 调色板类型 3 + tRNS（调色板按出现频次降序排列，常见颜色用小索引）；
   - 灰度 + 唯一透明灰度值 → 类型 0 + tRNS；灰度带 alpha → 类型 4；
   - 唯一透明 RGB 值 → 类型 2 + tRNS；不透明 → 类型 2（去掉恒为 255 的 alpha 通道）；
   - 其余 → 类型 6。
3. **滤波**：尝试 7 种策略（固定滤波 0–4，以及逐行最小和、逐行最小熵），用 zlib level 9 实际压缩后取最小者。
   关键发现：截图有大量整行重复，未滤波（None）能让 LZ77 直接跨行匹配整行；
   逐行最小和启发式反而会破坏这种匹配——在 practice 集上固定 None 在 8 图中的 5 图上最优。
   之后再按 90 行分块选滤波：每块在前 32 KiB 已选数据的上下文中评分（level 6 评分以省时间），
   拼装后用 level 9 全图压缩验证，只有确实更小才采用。
4. **压缩**：对优胜的滤波结果试 6 组 zlib 参数（level 9，策略 default / filtered / Huffman-only / fixed，
   memLevel 9 与 8），取最小输出。
5. **写出**：仅 IHDR / [PLTE] / [tRNS] / IDAT / IEND，CRC 正确，单个 IDAT、单条 zlib 流，位深 8、非隔行。
6. **确定性**：固定试验顺序，不读时钟、不使用随机数、不写时间戳，两次运行字节完全相同。

## Practice 集成绩（8 图，kit 自带）

分数公式：每图 `1000 × (floor − bytes) / (floor − target)`，`floor = 2 × scale`，`target = scale / 2`
（`scale` 为 manifest 中的 scale compressor 尺寸）；总分 = 1000 × 8 图平均分。
基线为按描述复现的 fixed-paeth（RGBA、全行 Paeth、zlib level 9 默认策略），用我自己的独立解码器验证。

| 实例 | 主题 | 颜色类型 | 本作品 | 基线 | scale | 得分 |
|------|------|----------|--------|------|-------|------|
| i001 | flat | 3 调色板 | 12,496 | 25,099 | 13,547 | 718.37 |
| i002 | rich | 2 RGB | 49,060 | 59,994 | 55,063 | 739.34 |
| i003 | alpha | 6 RGBA | 104,690 | 107,297 | 107,892 | 686.45 |
| i004 | grey | 0 灰度 | 108,687 | 159,860 | 110,521 | 677.73 |
| i005 | flat | 3 调色板 | 16,521 | 30,157 | 18,669 | 743.36 |
| i006 | rich | 2 RGB | 178,823 | 203,550 | 185,295 | 689.95 |
| i007 | alpha | 6 RGBA | 60,890 | 78,176 | 64,285 | 701.87 |
| i008 | grey | 0 灰度 | 24,897 | 44,018 | 26,807 | 714.16 |
| **合计** | | | **556,064** | **708,151** | **582,079** | |

- **总分：708,904**（基线 420,399，高出 288,505 分，约 +68.6%），满足“严格高于 house 基线”的获奖资格。
- 总字节为 scale 的 0.955 倍；比基线小 21.5%。
- 早期版本对照：仅逐行最小和滤波 + 多 zlib 参数（v1）为 625,786 分；
  改为 7 种滤波实测取优（v2）为 701,094 分；再加 90 行分块滤波（v3）为 708,904 分。

## 耗时与确定性

- 完整 8 图一轮：本地约 23.5 秒与 25.3 秒（两次运行，Node 24，单核 CPU 占用为主），
  远低于 60 秒总时限；在 1 CPU 的评测容器里预计约 25–35 秒。
- 两次运行输出逐字节相同（sha256 逐文件比对无差异）。
- 内存：峰值远低于 512 MB（同时持有 7 份滤波后数据，约数十 MB）。

## 验证（未运行任何 kit 代码）

- 用我自己写的独立 PNG 解码器（`/tmp` 中的测试脚本，不在提交仓库内）解码全部 8 个输出：
  格式检查通过（仅允许的 chunk、CRC 正确、位深 8、非隔行、单条 zlib 流），
  尺寸均为 1280×720，**全部像素 RGBA 与输入逐字节相等**（含全透明像素的颜色）。
- 基线尺寸由按其公开描述复现的实现算出（RGBA + 全行 Paeth + level 9），未执行 kit 的基线代码；
  分数按 RULES 公布的公式与 practice manifest 的 floor/target 算出。
- 仓库大小：`main.ts` 两份副本（各约 19.4 KB）+ 本 README，远低于 1 MiB 上限。

## 剩余短板与阻碍

- 与 RULES 所述的参考压缩器（约 760–790 分，optimal-parsing deflate 风格）仍有差距：
  本作品用的是 Node 内置 zlib，未实现自定义最优解析 deflate，也未做逐行暴力滤波搜索；
  这是下一步可继续改进的方向，但要在 60 秒时限内完成 8 图，实现与耗时风险都较大。
- **未提交**：提交需要用户本人在 make.fun 登录，悬赏本身今日 13:00 CST 才开放；
  决赛集由 drand round 34375212 在决赛阶段开始后抽取，practice 集成绩仅供参考。
- 决赛集主题顺序与 practice 集相同（flat / rich / alpha / grey 各两图），程序不依赖具体图片内容，
  对四类主题均有对应表示，泛化风险主要来自未见过的图片细节，而非主题本身。
