export function generationError(raw?: string): string {
  if (!raw) return '生成失败，请检查本地服务后重新提交。';
  const message = raw.toLowerCase();
  if (/out of memory|cuda.*memory|显存|oom/.test(message)) return 'GPU 显存不足：请先结束其他 GPU 任务，或切换快速画质后重新提交。';
  if (/cuda|cublas|device-side|illegal memory|no kernel/.test(message)) return 'GPU 推理失败：请检查 GPU 状态，重启本地生成服务后重新提交。';
  if (/lora.*unavailable|lora.*not_found|historical_lora/.test(message)) return 'LoRA 文件无法加载：请关闭 LoRA 或重新选择已安装的版本，再提交任务。';
  if (/model.*not_found|checkpoint|unet_name|clip_name|vae_name|not in list|no such file/.test(message)) return '模型加载失败：所需模型文件不可用，请检查文件后重新选择模型。';
  if (/asset_not_found|reference_asset|asset_path|image.*not_found/.test(message)) return '参考素材无法读取：请移除失效素材并重新选择图片。';
  if (/offline|fetch failed|econnrefused|comfy_http|timeout|unreachable/.test(message)) return '本地生成服务连接失败：请检查服务是否运行，再重新提交。';
  if (/persist|output.*not_found|output_file/.test(message)) return '结果保存失败：请检查输出目录与磁盘空间，保留任务记录后重试保存。';
  if (/model_unsupported|unknown_job|unknown_tool/.test(message)) return '当前模型无法执行这个任务，请重新选择模型与任务类型。';
  try {
    const find = (value: unknown): string | null => {
      if (!value || typeof value !== 'object') return null;
      if (Array.isArray(value)) { for (const child of value) { const text = find(child); if (text) return text; } return null; }
      const object = value as Record<string, unknown>;
      for (const key of ['exception_message', 'message', 'error']) if (typeof object[key] === 'string') return object[key] as string;
      for (const child of Object.values(object)) { const text = find(child); if (text) return text; }
      return null;
    };
    const detail = find(JSON.parse(raw));
    if (detail && detail !== raw) return generationError(detail);
  } catch { /* Plain errors are handled below. */ }
  return raw.length < 90 && raw !== 'Error' ? `生成失败：${raw}。请重新编辑后提交；再次失败时检查本地服务。` : '生成失败：本地推理未完成，请重新编辑后提交；再次失败时检查生成服务日志。';
}
