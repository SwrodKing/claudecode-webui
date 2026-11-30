# 重新生成 `src/lib/heroDots.data.ts`

新对话页背景那个人形点阵是**从一张立绘直接转出来的**，不是手画的几何图形。
`heroDots.data.ts` 是生成物，改图之后按下面三步重新生成。

## 1. 为什么放在构建期

采样要 `Image` + `canvas.getImageData`，这是一次几百万像素的逐像素读。
放运行时意味着首屏要多解码一张大图、再多读一遍像素——而首屏正是最该快的一屏。
生成之后的产物只有 2.5KB（base64），解析成本可以忽略。

## 2. 步骤

```bash
# ① 把立绘放到脚本能取到的位置（同源，避免 canvas 被跨域污染导致 getImageData 抛错）
cp <立绘>.webp /tmp/herosrv/hero.webp
cp scripts/sample-hero.html /tmp/herosrv/gen.html
cd /tmp/herosrv && python3 -m http.server 8899

# ② 浏览器打开 http://127.0.0.1:8899/gen.html
#    页面里的 <pre> 是 JSON：{ STEP, cols, rows, pts: [[gx, gy, coverage%], …] }

# ③ 按 pts 里的三个数打包：覆盖率量化成 8 档、每点 3 bit、base64
#    （这段在浏览器控制台跑一遍最省事，见文件末尾的片段）
```

## 3. 采样口径（改参数前先读）

- **不能用二值 alpha**：立绘是白底，衣料是米白，两者亮度只差十几个点。
  判「不透明」会把整条裙子连同背景一起吃掉。这里用「离白多远」当权重：
  `(252 - luminance) / 90`，再夹到 `[0, 1]`。
- **网格步长 1.9**（viewBox 宽 100 的坐标系里）。步长大于 2.5 时头部的椭圆会被
  采样成方块——点距必须小于最细结构的宽度。
- **3×3 覆盖率**：边缘那一圈点取周围 9 个采样点的平均，按覆盖比例收缩半径与
  不透明度。只判格点中心在不在形状里，斜边就是台阶。
- **忽略颜色**。这一步是有意的：运行时只用品牌色 `--c-brand` 画圆点，
  所以同一份数据在明暗两套主题下都能用，换主题不需要重采样。

## 4. 打包片段（浏览器控制台）

```js
const j = JSON.parse(document.getElementById("o").textContent);
const cov = new Uint8Array((j.cols + 1) * (j.rows + 1));
for (const [gx, gy, c] of j.pts) cov[gy * (j.cols + 1) + gx] = c;
const q = (c) => (c === 0 ? 0 : Math.min(7, Math.max(1, Math.round((c / 100) * 7))));
const bytes = [];
let acc = 0, bits = 0;
for (const v of cov) {
  acc = (acc << 3) | q(v);
  bits += 3;
  if (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 0xff); }
}
if (bits > 0) bytes.push((acc << (8 - bits)) & 0xff);
btoa(String.fromCharCode(...bytes));
```

把结果填进 `heroDots.data.ts` 的 `heroDotsBitmap`（**一个模板字符串，不要用 `+` 拼接**：
base64 里本身就有 `+`，按 `+` 切分会把数据切坏）。然后跑一次
`heroDots.test.ts`——它钉住解码出来的点数与包围盒，数据被切坏时会红。
