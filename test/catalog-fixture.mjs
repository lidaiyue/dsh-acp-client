/**
 * Representative `session/new` catalog, shaped like the official CodeBuddy
 * ACP response. Tests should parse this rather than hardcoding production lists.
 *
 * Model descriptions follow the official ACP form: display name joined with
 * the agent's credit string (`Name · xN credits`). A few entries use 免费 /
 * 积分 wording, and a few omit credit text so the badge can be absent.
 */
export const CATALOG_MODELS = [
  { value: "hy4std", name: "Hy4", description: "Hy4 · x3.31 credits" },
  { value: "hy4flash-free", name: "Hy4 flash", description: "Hy4 flash · x0.00 credits" },
  { value: "hy4flash", name: "Hy4 flash", description: "Hy4 flash · x0.34 credits" },
  { value: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", description: "DeepSeek-V4.1-Flash · x0.00 credits" },
  { value: "glm-5.3", name: "GLM-5.3", description: "GLM-5.3 · 0.79 积分" },
  { value: "glm-5.3-flash", name: "GLM-5.3-Flash", description: "GLM-5.3-Flash · x0.06 credits" },
  { value: "glm-5.3-flashx", name: "GLM-5.3-FlashX", description: "GLM-5.3-FlashX · x0.14 credits" },
  { value: "glm-5.2", name: "GLM-5.2", description: "GLM-5.2 · x0.79 credits" },
  { value: "space-bunny", name: "Space-Bunny", description: "Space-Bunny · 免费" },
  { value: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", description: "MiniMax-M3.1-Flash · x0.29 credits" },
  { value: "minimax-m3-pay", name: "MiniMax-M3", description: "MiniMax-M3" },
  { value: "minimax-m2.7", name: "MiniMax-M2.7", description: "MiniMax-M2.7 · x1.62 credits" },
  { value: "kimi-k3.1-pro-highspeed", name: "Kimi-K3.1-Pro-Highspeed", description: "Kimi-K3.1-Pro-Highspeed · x3.31 credits" },
  { value: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", description: "Kimi-K3.1-Pro · x3.31 credits" },
  { value: "kimi-k3-2", name: "Kimi-K3", description: "Kimi-K3" },
  { value: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", description: "Kimi-K2.8-Preview · x0.77 credits" },
  { value: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", description: "DeepSeek-V4-Pro · x3.33 credits" },
  { value: "step-5-preview", name: "Step-5-Preview", description: "Step-5-Preview · x1.65 credits" },
  { value: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", description: "Xiaomi MiMo-V2.6-Pro · x1.39 credits" }
];

export const CURRENT_MODEL_ID = "deepseek-v4.1-flash";

/**
 * Official CodeBuddy ACP `thought_level` config option, as advertised on
 * session/new. Values are the agent's own ids (not remapped to DeepSeek
 * off|low|high|max).
 */
export const THOUGHT_LEVEL_OPTION = {
  id: "thought_level",
  category: "thought_level",
  type: "select",
  name: "Deep Thinking",
  description: "Choose reasoning effort level for this session",
  currentValue: "enabled",
  options: [
    { value: "disabled", name: "Off", description: "Standard response without extended thinking" },
    { value: "low", name: "Low", description: "Light reasoning" },
    { value: "medium", name: "Medium", description: "Balanced reasoning" },
    { value: "high", name: "High", description: "Deep reasoning" },
    { value: "xhigh", name: "X-High", description: "Very deep reasoning" },
    { value: "max", name: "Max", description: "Maximum reasoning effort" },
    { value: "enabled", name: "On (default)", description: "Use the model default effort" }
  ]
};

export const THOUGHT_LEVEL_IDS = THOUGHT_LEVEL_OPTION.options.map((item) => item.value);

export const CATALOG_FIXTURE = {
  models: {
    currentModelId: CURRENT_MODEL_ID,
    availableModels: CATALOG_MODELS.map((item) => ({
      modelId: item.value,
      name: item.name,
      description: item.description
    }))
  },
  configOptions: [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: CURRENT_MODEL_ID,
      options: CATALOG_MODELS.map((item) => ({
        value: item.value,
        name: item.name,
        description: item.description
      }))
    },
    { ...THOUGHT_LEVEL_OPTION }
  ]
};
