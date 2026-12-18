// 发出去的图有没有被模型收下。
//
// 现在不做发图前的白名单：新模型基本都是多模态的，默认所有模型都能看图，图原样发过去。
// 真遇到不支持的，只有两种表现，都在这一问收尾时认出来再提示：
//   1. 上游直接拒收（400 之类），报错里会提到图片 / 视觉 / 多模态；
//   2. 模型收下了，但回复里说自己看不了图。

/** 提示里推荐的模型：换成支持看图的。 */
const RECOMMENDED = '支持看图的模型';

/** 换模型之外的办法。 */
const ALTERNATIVE = '或者把图里的关键内容用文字写一下再发';

/** 上游报错里提到图 / 视觉 / 多模态：多半是这次带图的请求被拒了。 */
const IMAGE_REJECTION = /image|图片|图像|vision|visual|multimodal|多模态|看图/i;

/**
 * 带图的请求失败时补在报错后面的一句。报错和图无关（额度用完、网关超时）就原样返回。
 * 只说「可能」：报错提到 image 也可能是图太大、格式不对。
 */
export function withImageErrorHint(error: string, modelName: string): string {
  if (!IMAGE_REJECTION.test(error)) return error;
  return `${error}\n这次带了图片，${modelName} 可能不支持看图。要看图，在输入框旁把模型换成${RECOMMENDED}再发一次；${ALTERNATIVE}。`;
}

/**
 * 回复里是不是在说「我看不到这张图」。只认否定 + 看图这个动作的搭配，
 * 「这个图标不支持透明背景」这类说法不算。
 */
const CANNOT_SEE = [
  /看不了[^。！？\n]{0,6}图/,
  /看(不到|不见)[^。！？\n]{0,6}图/,
  /图[^。！？\n]{0,6}看(不了|不到|不见)/,
  /(无法|没法|不能)[^。！？\n]{0,8}(查看|看到|看见|识别|读取|处理|理解)[^。！？\n]{0,6}(图|图片|图像)/,
  /不支持[^。！？\n]{0,6}(图片|图像|看图)/,
  /(cannot|can't|unable to|not able to)[^.\n]{0,40}(see|view|read|process|access)[^.\n]{0,24}image/i,
  /(don't|do not)[^.\n]{0,20}(support|see|view)[^.\n]{0,24}image/i,
  /image[^.\n]{0,30}(not supported|unsupported|not allowed)/i,
];

export function cannotSeeImagesReply(text: string): boolean {
  return CANNOT_SEE.some((pattern) => pattern.test(text));
}

/** 模型自己说看不了图时，挂在对话里的那句提示。 */
export function cannotSeeImagesHint(modelName: string): string {
  return `${modelName} 好像看不了图（它自己在回复里说的）。要看图，在输入框旁把模型换成${RECOMMENDED}再发一次；${ALTERNATIVE}。`;
}
