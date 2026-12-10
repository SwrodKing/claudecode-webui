// Excel 数字格式（ECMA-376 的格式代码）的只读解释器。
//
// 为什么不引 `ssf`（SheetJS 那套，Apache-2.0）：我们只求值、不写回、不求公式，
// 为「把金额显示成 ¥1,234.50」引一个第三方包不划算。这里覆盖 Excel 里真正会出现
// 的那些：千分位、小数位、百分比、货币符号、科学计数、分数、文本占位，以及
// `[Red]` / `[<=100]` 这类修饰与 `_x` / `*x` 排版指令。
//
// 口径：**格式串只影响显示，不影响值**。`12.5%` 的格子内部是 0.125，显示成
// 「12.5%」——右侧栏读表要的是后者。这也是不把 `1234.5` 原样 `String()` 出来的
// 原因：金额列、百分比列照原值显示会让量级整个读错。
//
// 不做的：`[条件]` 的实际比较（只按值的符号选段，与 Excel 在无负号段时的行为一致）、
// 区域相关的日期格式（日期由 `xlsx.ts` 的 `formatExcelDate` 单独处理）、
// `?` 的对齐留白与 `*x` 的填充重复（右侧栏没有列宽概念）。

/** 一段格式串解析出来的渲染参数。 */
interface Section {
  /** 数字骨架之前的字面量（货币符号、单位）。 */
  prefix: string;
  /** 数字骨架之后的字面量。 */
  suffix: string;
  /** 小数部分**必显示**位数（`0` 的个数）。 */
  minDecimals: number;
  /** 小数部分**最多**位数（`0` 与 `#` 的个数）。 */
  maxDecimals: number;
  /** 整数部分最少位数（`0` 的个数）。 */
  minInt: number;
  /** 千分位分组。 */
  grouping: boolean;
  /** 乘以 100 的次数（段内 `%` 的个数）。 */
  percent: number;
  /** 除以 1000 的次数（数字骨架末尾的逗号）。 */
  scale: number;
  /** 科学计数：`E+` / `E-` 后面跟几个 `0`。 */
  scientific: { plus: boolean; digits: number } | null;
  /** 分数分母的最大位数（`# ?/?` 是 1，`# ??/??` 是 2）；0 表示不是分数。 */
  fractionDigits: number;
  /** 分数格式里有没有整数部分（`# ?/?` 有，`?/?` 没有）。 */
  fractionWhole: boolean;
  /** 骨架里有小数点（`0.` 这种：整数后面要留一个点）。 */
  hasDot: boolean;
  /** 骨架里有数字占位符。没有时这一段只输出字面量（`;;"-";` 里的零值段）。 */
  hasDigits: boolean;
  /** `@` 文本占位。 */
  text: boolean;
  /** `General`（不套格式）。 */
  general: boolean;
}

/**
 * 把格式串切成若干段（`正;负;零;文本`），尊重引号与转义。
 *
 * 引号里的分号是字面量（`"a;b"` 是一个字符），切错会把一段格式拆成两段，
 * 结果是「整列数字都套上了后半截格式」——不报错，只是数字变了。
 */
export function splitSections(code: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "\\") {
      cur += ch;
      if (i + 1 < code.length) {
        cur += code[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      quoted = !quoted;
      cur += ch;
      continue;
    }
    if (ch === ";" && !quoted) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const isPlaceholder = (ch: string) => ch === "0" || ch === "#" || ch === "?";

/** 解析一段格式串（不含分号分隔）。 */
function parseSection(src: string): Section {
  const out: Section = {
    prefix: "",
    suffix: "",
    minDecimals: 0,
    maxDecimals: 0,
    minInt: 0,
    grouping: false,
    percent: 0,
    scale: 0,
    scientific: null,
    fractionDigits: 0,
    fractionWhole: false,
    hasDot: false,
    hasDigits: false,
    text: false,
    general: false,
  };
  // 数字骨架是否已经开始：决定字面量归 prefix 还是 suffix。
  let started = false;
  let sawDot = false;
  let intZeros = 0;
  let fracZeros = 0;
  let fracAny = 0;
  const digitAt: number[] = [];
  const commaAt: number[] = [];
  let slashAt = -1;
  let lastSpace = -1;

  const literal = (s: string) => {
    if (!s) return;
    if (!started) out.prefix += s;
    else out.suffix += s;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "G" || ch === "g") {
      // `General` / `GENERAL`：整段不套格式。只认整词，避免把别处的 G 吃掉。
      if (/^general/i.test(src.slice(i))) {
        out.general = true;
        i += "General".length - 1;
        continue;
      }
      literal(ch);
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let buf = "";
      while (j < src.length && src[j] !== '"') {
        buf += src[j];
        j += 1;
      }
      literal(buf);
      i = j;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 < src.length) literal(src[i + 1]);
      i += 1;
      continue;
    }
    // `_x`：留一个空格宽度的空白（用于与上下行的括号对齐）。
    if (ch === "_") {
      literal(" ");
      i += 1;
      continue;
    }
    // `*x`：把 x 重复填满列宽。右侧栏没有列宽概念，直接丢掉。
    if (ch === "*") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let buf = "";
      while (j < src.length && src[j] !== "]") {
        buf += src[j];
        j += 1;
      }
      i = j;
      // `[$¥-804]` / `[$€-x-euro2]`：货币符号是**要显示的字面量**。
      if (buf.startsWith("$")) literal(buf.slice(1).split("-")[0]);
      // `[Red]` / `[Color10]` / `[<=100]` / `[h]` 一律忽略：颜色由渲染层按底色决定，
      // 条件只影响选段，而选段已经按值的符号做过了。
      continue;
    }
    if (ch === "@") {
      out.text = true;
      started = true;
      out.hasDigits = true;
      continue;
    }
    if (isPlaceholder(ch)) {
      started = true;
      out.hasDigits = true;
      digitAt.push(i);
      if (sawDot) {
        fracAny += 1;
        if (ch === "0" || ch === "?") fracZeros += 1;
      } else if (ch === "0" || ch === "?") {
        intZeros += 1;
      }
      continue;
    }
    if (ch === ".") {
      started = true;
      sawDot = true;
      out.hasDot = true;
      continue;
    }
    if (ch === ",") {
      commaAt.push(i);
      continue;
    }
    if (ch === "%") {
      out.percent += 1;
      literal("%");
      continue;
    }
    if (ch === "/") {
      slashAt = i;
      continue;
    }
    if (ch === " ") {
      lastSpace = i;
      started = true;
      continue;
    }
    if (ch === "E" || ch === "e") {
      // `E+00` / `E-00`：科学计数。后面必须跟符号与占位符，否则是普通字面量。
      const m = /^[Ee]([+-])(0+)/.exec(src.slice(i));
      if (m && digitAt.length > 0) {
        out.scientific = { plus: m[1] === "+", digits: m[2].length };
        i += m[0].length - 1;
        continue;
      }
      literal(ch);
      continue;
    }
    literal(ch);
  }

  const lastDigit = digitAt.length > 0 ? digitAt[digitAt.length - 1] : -1;
  const firstDigit = digitAt.length > 0 ? digitAt[0] : -1;
  // 末尾逗号是「按千缩放」，中间逗号才是千分位分组。
  out.scale = commaAt.filter((at) => at > lastDigit).length;
  out.grouping = commaAt.some((at) => at > firstDigit && at < lastDigit);
  out.minInt = intZeros;
  out.minDecimals = fracZeros;
  out.maxDecimals = fracAny;

  if (slashAt >= 0) {
    // 分数的结构是 `[整数占位符][空格][分子]/[分母]`。按位置切开三组，
    // 不能靠小数点判断——分数格式里根本没有小数点。
    const denAt = digitAt.filter((at) => at > slashAt);
    const numAt = digitAt.filter((at) => at < slashAt && at > lastSpace);
    const wholeAt = digitAt.filter((at) => at < slashAt && at <= lastSpace);
    if (denAt.length > 0 && numAt.length > 0) {
      out.fractionDigits = Math.min(denAt.length, 3);
      out.fractionWhole = wholeAt.length > 0;
      // 整数部分只在 `0` 占位符下强制显示（`# 0/0`），`#` 是「非零才显示」。
      out.minInt = wholeAt.length > 0 && src[wholeAt[0]] === "0" ? 1 : 0;
      out.minDecimals = 0;
      out.maxDecimals = 0;
    }
  }
  return out;
}

/** 不套格式时的显示：去掉浮点噪声（`0.30000000000000004`）。 */
function plain(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  if (Math.abs(value) >= 1e10) return String(value);
  return String(Math.round(value * 1e10) / 1e10);
}

/**
 * 按 Excel 格式代码显示一个数值。
 *
 * @param value 单元格里的原始数值（未乘 100 的百分比也在内）。
 * @param code  格式代码（`#,##0.00` 这种）；空串或 `General` 按原值显示。
 */
export function formatValue(value: number, code: string): string {
  if (!Number.isFinite(value)) return String(value);
  const trimmed = code.trim();
  if (!trimmed || /^general$/i.test(trimmed)) return plain(value);

  const sections = splitSections(trimmed);
  // `;;;` 三段全空是 Excel 的「隐藏这个值」，不是「没格式」。
  if (sections.length > 1 && sections.every((s) => s.trim() === "")) return "";

  const negative = value < 0;
  // 选段：1 段全用；2 段（正零 / 负）；3 段（正 / 负 / 零）；4 段最后一段是文本。
  let src: string;
  if (negative && sections.length >= 2) src = sections[1];
  else if (value === 0 && sections.length >= 3) src = sections[2];
  else src = sections[0];

  const sec = parseSection(src);
  if (sec.text) return plain(value);
  if (sec.general) return `${negative && sections.length < 2 ? "-" : ""}${plain(value)}`;
  if (src.trim() === "") return "";
  // 这一段只有字面量（`;;"-";` 里的零值段就是这种）：只输出字面量，不补 0。
  if (!sec.hasDigits) return `${sec.prefix}${sec.suffix}`;

  // 负数用第二段时按绝对值渲染：负号由那一段自己写（`(0.00)` / `-0.00`）。
  const magnitude = negative && sections.length >= 2 ? Math.abs(value) : value;
  const body = renderNumber(sec, magnitude);
  // 单段格式的负号由这里补（Excel 的默认行为）。
  const sign = magnitude < 0 ? "-" : "";
  return `${sign}${sec.prefix}${body}${sec.suffix}`;
}

function renderNumber(sec: Section, n: number): string {
  const abs = Math.abs(n) / 1000 ** sec.scale * 100 ** sec.percent;
  if (sec.scientific) return renderScientific(sec, abs);
  if (sec.fractionDigits > 0) return renderFraction(sec, abs);
  // `toFixed` 最多 100 位，但超过 15 位已经没有意义（double 精度到头了）。
  const decimals = Math.min(sec.maxDecimals, 15);
  const fixed = abs.toFixed(decimals);
  let [int, frac = ""] = fixed.split(".");
  while (frac.length > sec.minDecimals && frac.endsWith("0")) frac = frac.slice(0, -1);
  if (int.length < sec.minInt) int = "0".repeat(sec.minInt - int.length) + int;
  // `#.##` 的整数部分是「有才显示」：0.5 要显示成 `.5` 而不是 `0.5`。
  if (int === "0" && sec.minInt === 0) int = "";
  if (sec.grouping) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (frac) return `${int}.${frac}`;
  // `0.` 这种格式要留一个小数点；`0` 则不留。
  return sec.hasDot && sec.maxDecimals === 0 ? `${int}.` : int;
}

function renderScientific(sec: Section, abs: number): string {
  const exp = sec.scientific;
  if (!exp) return plain(abs);
  const intDigits = Math.max(1, sec.minInt);
  let e = 0;
  let mantissa = abs;
  if (abs > 0) {
    e = Math.floor(Math.log10(abs) / intDigits) * intDigits;
    mantissa = abs / 10 ** e;
    // 浮点误差的边界修正：`1000` 可能算成 `9.999…`，把它推回 10^intDigits。
    while (mantissa >= 10 ** intDigits) {
      mantissa /= 10;
      e += 1;
    }
    while (mantissa < 1 && mantissa > 0) {
      mantissa *= 10;
      e -= 1;
    }
  }
  const decimals = Math.min(sec.maxDecimals, 15);
  let [int, frac = ""] = mantissa.toFixed(decimals).split(".");
  while (frac.length > sec.minDecimals && frac.endsWith("0")) frac = frac.slice(0, -1);
  if (int.length < sec.minInt) int = "0".repeat(sec.minInt - int.length) + int;
  const head = frac ? `${int}.${frac}` : int;
  const sign = e < 0 ? "-" : exp.plus ? "+" : "";
  return `${head}E${sign}${String(Math.abs(e)).padStart(exp.digits, "0")}`;
}

/** `# ?/?`：连分数近似。分母最大 10^n-1，穷举即可（n ≤ 3 时最多 999 次）。 */
function renderFraction(sec: Section, abs: number): string {
  const maxDen = 10 ** sec.fractionDigits - 1;
  const whole = Math.trunc(abs);
  const rest = abs - whole;
  let bestNum = 0;
  let bestDen = 1;
  let bestErr = rest;
  for (let den = 1; den <= maxDen; den += 1) {
    const num = Math.round(rest * den);
    const err = Math.abs(rest - num / den);
    if (err < bestErr - 1e-12) {
      bestErr = err;
      bestNum = num;
      bestDen = den;
    }
  }
  // 分子为 0 或恰好凑成整 1：只留整数部分。
  if (bestNum === 0 || bestNum === bestDen) {
    const value = bestNum === bestDen ? whole + 1 : whole;
    return sec.fractionWhole || sec.minInt > 0 || value !== 0 ? String(value) : "";
  }
  const frac = `${bestNum}/${bestDen}`;
  return whole > 0 ? `${whole} ${frac}` : frac;
}
