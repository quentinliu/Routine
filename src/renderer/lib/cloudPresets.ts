// ===== 云端模型预设（OpenAI 兼容接口）=====
// 仅渲染层 UI 便捷填充使用；配置形状仍为 CloudProviderConfig { baseURL, apiKey, model }，
// 不改共享类型与持久化格式。模型列表仅作 datalist 候选，用户始终可手输任意模型。

import { ZHIPU_BASE_URL } from '../../shared/types';

export interface CloudPreset {
  id: string;
  label: string;
  baseURL: string;
  models: string[];
  /** API Key 申请入口（平台控制台） */
  keyUrl: string;
}

export const CLOUD_PRESETS: CloudPreset[] = [
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseURL: ZHIPU_BASE_URL,
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
    keyUrl: 'https://open.bigmodel.cn'
  },
  {
    // Coding Plan 套餐端点：套餐 Key 与标准 API Key 互不通用（2026-10-16 起分类管理），用错 Key 不消耗套餐额度
    id: 'zhipu-coding',
    label: '智谱 GLM Coding',
    baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
    models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'],
    keyUrl: 'https://open.bigmodel.cn/glm-coding'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    models: ['deepseek-flash', 'deepseek-v4-pro'],
    keyUrl: 'https://platform.deepseek.com'
  },
  {
    id: 'qwen',
    label: '通义千问',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'],
    keyUrl: 'https://bailian.console.aliyun.com'
  },
  {
    id: 'kimi',
    label: 'Kimi',
    baseURL: 'https://api.moonshot.cn/v1',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    keyUrl: 'https://platform.moonshot.cn'
  }
];

/** 按 baseURL 匹配预设（忽略首尾空白与末尾斜杠），无匹配返回 null（即自定义） */
export function matchPreset(baseURL: string): CloudPreset | null {
  const normalized = baseURL.trim().replace(/\/+$/, '');
  return (
    CLOUD_PRESETS.find((p) => p.baseURL.replace(/\/+$/, '') === normalized) ?? null
  );
}
