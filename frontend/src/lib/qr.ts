// 二维码渲染：把一段文本（微信扫码登录的 qrcode_img_content）画成 SVG。
//
// 为什么不自己写 QR 编码：纠错、掩码、版本选择都是几十页的规范，写错了不报错、
// 只是扫不出来。用 `qrcode-generator`（MIT，零依赖，纯 JS，能画 SVG）。
//
// 为什么返回 SVG 字符串而不是 React 节点：这个包本来就有 createSvgTag；我们只用
// 它生成**不带任何用户输入**的几何图形（数据是微信服务端给的二维码链接，而 SVG
// 里的坐标/路径全部是包自己算出来的数字），不存在注入面。仍然只走
// `dangerouslySetInnerHTML` 这一处、且只给它 `createSvgTag` 的输出。
import qrcode from "qrcode-generator";

/** qrSvg 把文本编成一张 SVG 二维码（白底黑块，带边距，随容器缩放）。 */
export function qrSvg(text: string): string {
  if (!text) return "";
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}
