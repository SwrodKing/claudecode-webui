// 聊天 id 的显示形态。
//
// 平台侧的聊天 id 是**不透明标识**（QQ 的 group_openid / user_openid、钉钉的
// conversationId），形如 `F1920F1D2070E03A570824C121669A17`：一长串十六进制，
// 既读不出来历，也没有人需要看全。整串摆在列表里还会把「这条聊天叫什么」
// 挤成省略号，并且它是可以拿去平台后台检索的唯一凭据——界面上照原样显示，
// 等于把一份能用它定位真实群的东西留在别人的屏幕截图里。
//
// 所以统一走这里：留头尾供核对，中间打码。**只用于展示**——发给后端、写进日志
// 的永远是真值（绑定与投递都按原样传）。
//
// 打码是**默认**形态，不是强制的：排障时用户要拿整串去平台后台核对（「到底是哪个群」），
// 所以界面上每处打码旁边都配一个眼睛按钮，点开看明文（见 BotPage 的 ChatID）。
// 它挡的是「截图/旁人一眼看到」，不是「用户自己拿不到」。
import type { Locale } from "./i18n";

/** 打码用的占位符（与设置页密钥脱敏是同一个字符）。 */
const DOT = "•";

/**
 * 把聊天 id 打成「头 6 尾 4」的形态。
 *
 * 短 id（≤ 12）只留首尾各 2 个字符：头 6 尾 4 在短 id 上会几乎不剩打码的部分，
 * 那就不叫脱敏了。
 */
export function maskChatID(id: string): string {
  const chars = [...(id ?? "")];
  if (chars.length === 0) return "";
  if (chars.length <= 12) {
    if (chars.length <= 4) return DOT.repeat(chars.length);
    return chars.slice(0, 2).join("") + DOT.repeat(chars.length - 4) + chars.slice(-2).join("");
  }
  return chars.slice(0, 6).join("") + DOT.repeat(6) + chars.slice(-4).join("");
}

/**
 * 一条聊天的显示名：优先平台给的聊天名（群名 / 对方昵称），没有就用打码后的 id。
 *
 * QQ 的群事件不带群名，所以「没有名字」是常态而不是异常——那时界面上要显示
 * 的是**可辨认**的东西（脱敏 id 的头尾），而不是「未命名」这种什么信息都没有的
 * 占位文字。
 */
export function chatDisplayName(title: string | undefined, chatID: string, locale: Locale = "zh"): string {
  const name = (title ?? "").trim();
  if (name) return name;
  const masked = maskChatID(chatID);
  return masked || (locale === "en" ? "Unnamed chat" : "未命名聊天");
}
