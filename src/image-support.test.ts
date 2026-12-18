// 带图的请求：上游拒收时报错后面补提示；模型自己说看不了图时认出来。
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cannotSeeImagesHint, cannotSeeImagesReply, withImageErrorHint } from './image-support.ts';

describe('withImageErrorHint', () => {
  it('报错提到图片 / 视觉 / 多模态时补一句换模型的建议', () => {
    for (const error of [
      '400 image input is not supported for this model',
      'invalid_request_error: 该模型不支持图片输入',
      'model does not support vision',
      '上游返回 400：multimodal content rejected',
    ]) {
      const hinted = withImageErrorHint(error, 'glm-5.3-flash');
      assert.ok(hinted.startsWith(`${error}\n`), error);
      assert.ok(hinted.includes('glm-5.3-flash 可能不支持看图'), error);
      assert.ok(hinted.includes('支持看图的模型'), error);
    }
  });

  it('报错和图无关时原样返回', () => {
    for (const error of ['402 额度用完', '网关超时', '模型请求失败']) {
      assert.equal(withImageErrorHint(error, 'Opus'), error);
    }
  });
});

describe('cannotSeeImagesReply', () => {
  it('认得出模型说自己看不了图', () => {
    for (const text of [
      '抱歉，我看不了这张图。',
      '我看不到你发的图片',
      '这张图我看不见',
      '我无法查看图片内容',
      '我没法识别这张图像',
      '当前模型不支持图片输入',
      "I can't see the image you attached.",
      'I am unable to view images.',
      "I don't support image input.",
      'Image input is not supported.',
    ]) {
      assert.equal(cannotSeeImagesReply(text), true, text);
    }
  });

  it('正常回复和只是聊到图的不算', () => {
    for (const text of [
      '图里是一个登录页，密码框在右上角。',
      '这个图标不支持透明背景，我换了个写法。',
      '我先看看图片的尺寸，再决定怎么压缩。',
      '',
    ]) {
      assert.equal(cannotSeeImagesReply(text), false, text);
    }
  });

  it('提示里带上模型名和推荐模型', () => {
    const hint = cannotSeeImagesHint('DeepSeek-V4-Pro');
    assert.ok(hint.includes('DeepSeek-V4-Pro'));
    assert.ok(hint.includes('支持看图的模型'));
  });
});
