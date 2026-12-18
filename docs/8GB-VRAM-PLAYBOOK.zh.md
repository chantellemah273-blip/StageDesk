# 8GB 显存实战指南

[English](8GB-VRAM-PLAYBOOK.md) · [返回首页](../README.zh.md) · [自定义 LoRA 指南](CUSTOM-LORA-GUIDE.zh.md) · [模型接入指南](MODEL-RECIPES.zh.md)

本指南说明 StageDesk 如何围绕消费级 **8GB 显存笔记本**（以 RTX 5060 Laptop 8GB 为实操蓝本）设计生图、改图、视频、运镜与超分流程，以避免显存不足（OOM）。文中只描述本仓库真实存在的默认值与机制，不宣称任何具体机器上的实测帧率或耗时。

所有模型权重均需从官方或合法渠道获取，并放到 ComfyUI 可识别的位置。StageDesk 不内置权重、ComfyUI 本体或任何第三方 LoRA。

## 1. 默认配置已经假设了什么

`server/models/registry.mjs` 与 `config/models.example.json` 中的默认文件名本身就是一套面向小显存的混合量化方案。请把它们当作起点配方，而不是必须一字不差的文件名：

| 配置组 | 对应模型路线 | 默认权重 | 量化风格 |
| --- | --- | --- | --- |
| `qwen21_image` | `qwen21_stock_t2i`、`qwen21_stock_edit` | `qwen_image_2.1_int8_convrot.safetensors`、`qwen3vl_8b_w4a8.safetensors`、`qwen_image_2.1_vae_bf16.safetensors` | INT8 DiT + W4A8 文本编码器 + BF16 VAE |
| `krea2_turbo` | `krea2_turbo` | `krea2_turbo_fp8_scaled.safetensors`、`qwen3vl_4b_fp8_scaled.safetensors`、`qwen_image_vae.safetensors` | FP8 scaled DiT 与编码器 |
| `generate_image` | `z_image_turbo`（Beta） | `z_image_turbo_nvfp4.safetensors`、`qwen3_4b_z_image_bf16.safetensors`、`ae.safetensors` | NVFP4 DiT + BF16 文本编码器 |
| `edit_image` | `flux_klein_4b`（Beta） | `flux-2-klein-4b-fp8.safetensors`、`qwen_3_4b.safetensors`、`flux2-vae.safetensors` | FP8 DiT |
| `wan22_cinema` | `wan22_cinema_i2v`（默认视频） | `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf`、`Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors`、两个 LightX2V LoRA、`umt5_xxl_int8_convrot.safetensors`、`wan_2.1_vae.safetensors` | 高噪 GGUF Q5_K_M + 低噪 NVFP4 + INT8 文本编码器 |
| `wan22_fun_control` | `wan22_fun_control` | `Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf`、`...LowNoise-Q4_K_M.gguf`、LightX2V LoRA、UMT5 INT8、Wan 2.1 VAE | 双 GGUF Q4_K_M |
| `wan22_fun_camera` | `wan22_fun_camera` | `wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors`、`...low_noise...fp8_scaled.safetensors`、LightX2V LoRA、UMT5 INT8、Wan 2.1 VAE | FP8 scaled |
| `wan22_s2v` | `wan22_s2v` | `wan2.2_s2v_14B_fp8_scaled.safetensors`、`wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`、`wav2vec2_large_english_fp16.safetensors`、UMT5 INT8、Wan 2.1 VAE | FP8 S2V + FP16 音频编码器 |
| `wan22_video` | `wan22_i2v_lightning`（隐藏旧路线） | NVFP4 高 / 低噪 DiT + 对应 NVFP4 r64 LoRA、UMT5 INT8、Wan 2.1 VAE | NVFP4 蒸馏 |
| `upscale_video` / `upscale_image` | `seedvr2_upscale` | `seedvr2_ema_3b-Q4_K_M.gguf`、`ema_vae_fp16.safetensors` | GGUF Q4_K_M DiT + FP16 VAE |
| `upscale_video_fast` | `nomos2x_video` | `2xNomosUni_esrgan_multijpg.safetensors`（补帧另用 RIFE `rife_v4.26.safetensors`） | 轻量 ESRGAN 2× |
| `video_audio` | `mmaudio_v2a` | `mmaudio_large_44k_v2_fp16.safetensors`、VAE、Synchformer、CLIP ViT-H-14 FP16 | FP16 |
| `generate_video` | `minimax_h3_standard`（隐藏 Beta） | `minimax_h3_fl2va_pruned_w4a8_mixed.safetensors`、`qwen3vl_4b_int8_convrot.safetensors`、`minimax_h3_video_vae_int8_convrot.safetensors`、`mmh3-4b-ClipProj-v3-mlp.safetensors` | W4A8 DiT + INT8 编码器 / VAE |
| `vosr2_image` | `vosr2_image` | `bundle: "VOSR2"` | 外部 VOSR 2.0 加载器包 |
| `qwen3_tts` | `qwen3_tts` | `Qwen3-TTS-12Hz-1.7B-VoiceDesign`、`Qwen3-TTS-12Hz-1.7B-Base`、`models_subdir: qwen_tts` | 本地 Python 工作脚本（未内置） |

## 2. 量化与权重混合原则

### 2.1 权重格式选型

| 格式 | 常见文件 | StageDesk 加载方式 | 在 8GB 上的定位 |
| --- | --- | --- | --- |
| GGUF Q4_K_M | `.gguf` | `UnetLoaderGGUF`（ComfyUI-GGUF）。Wan 混合图中的 `.gguf` 文件会自动走该加载器。 | 体积最小的扩散权重，适合 14B 模型必须塞进紧张显存时使用；画质损失通常大于 Q5 / Q6。 |
| GGUF Q5_K_M | `.gguf` | 同上。 | 画质优于 Q4_K_M、体积适中；默认用于 Wan 电影精修的高噪段。 |
| FP8 scaled | `.safetensors` | `UNETLoader` / `CLIPLoader`。 | 在运行时支持 FP8 的 Blackwell 级消费卡上较均衡；Krea 2、Wan 3D 运镜与 S2V 的默认格式。 |
| INT8 ConvRot | `.safetensors` | `UNETLoader` / `CLIPLoader`。 | 压缩率较高、画质损失可控；默认用于 Qwen Image 2.1 与 UMT5。 |
| W4A8 | `.safetensors` | `UNETLoader` / `CLIPLoader`。 | 更激进的权重量化，适合大文本编码器（`qwen3vl_8b_w4a8`）或实验性 H3 路线。 |
| NVFP4 | `.safetensors` | `UNETLoader`。 | 面向 Blackwell 代 GPU 的 4-bit 权重；默认用于 Z-Image Turbo、Wan 低噪与 Lightning 路线。效果取决于具体权重与驱动支持。 |
| BF16 / FP16 | `.safetensors` | `UNETLoader` / `VAELoader` / `CLIPLoader`。 | 尽量用于 VAE 与小编码器；不要把完整 BF16 14B DiT 硬塞进 8GB。 |

### 2.2 与现有计算图匹配的混搭原则

- **先量化最大的张量，保护 VAE。** VAE 保持 FP16 / BF16（`*_vae_bf16`、`ema_vae_fp16`、`wan_2.1_vae`），并启用分块解码。
- **高噪段与低噪段职责不同。** `wan22_cinema_i2v` 刻意让高噪段保持未蒸馏（GGUF Q5_K_M、CFG 3.5、带负面提示词）以保留自然动态与光影，低噪段使用蒸馏 NVFP4 + LightX2V LoRA、CFG 1 收锐纹理。把高噪段换成重度蒸馏权重，动作容易变僵。
- **文本编码器要匹配模型族。** Qwen Image 2.1 用 `clip_stock`（`qwen3vl_8b_w4a8`）；Krea 2 用 `clip`（`qwen3vl_4b_fp8_scaled`）；Wan 用 `umt5_xxl_int8_convrot`；Z-Image 用 `qwen3_4b_z_image_bf16`。混用会导致加载失败或输出异常。
- **成对的 LoRA 必须一致。** Wan 两段流以强度 1.0 加载 `lora_high` 与 `lora_low`；高 / 低噪必须使用同一套权重族（默认的 LightX2V 4 步对，或 Lightning 的 NVFP4 r64 对）。
- **每个槽位只放一种量化。** 网关每个配置字段只解析一个文件名，不会自动回退；文件缺失时该路线会直接标为不可用，直到文件就位或你覆盖字段。

### 2.3 不改源码，覆盖权重文件名

1. 复制模板：

   ```sh
   cp config/models.example.json config/models.local.json
   ```

2. 只改你实际拥有文件的字段。以 `_` 开头的键是会被忽略的注释。组名与字段名必须与模板完全一致；出现未知组或未知字段时，网关启动会直接抛出 `INVALID_MODEL_CONFIG`。
3. 重启网关，让合并后的 `MODELS` 表重新加载。

8GB 笔记本的 `config/models.local.json` 示例：

```json
{
  "_comment": "Local overrides for an 8GB laptop. Filenames must match files visible to ComfyUI.",
  "qwen21_image": {
    "unet": "qwen_image_2.1_int8_convrot.safetensors",
    "clip_stock": "qwen3vl_8b_w4a8.safetensors",
    "vae": "qwen_image_2.1_vae_bf16.safetensors"
  },
  "krea2_turbo": {
    "unet": "krea2_turbo_fp8_scaled.safetensors",
    "clip": "qwen3vl_4b_fp8_scaled.safetensors",
    "vae": "qwen_image_vae.safetensors"
  },
  "wan22_cinema": {
    "unet_high": "wan2.2_i2v_high_noise_14B_Q5_K_M.gguf",
    "unet_low": "Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors",
    "lora_high": "wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors",
    "lora_low": "Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors",
    "clip": "umt5_xxl_int8_convrot.safetensors",
    "vae": "wan_2.1_vae.safetensors"
  },
  "upscale_image": {
    "dit": "seedvr2_ema_3b-Q4_K_M.gguf",
    "vae": "ema_vae_fp16.safetensors"
  },
  "upscale_video": {
    "dit": "seedvr2_ema_3b-Q4_K_M.gguf",
    "vae": "ema_vae_fp16.safetensors"
  }
}
```

经源码核对的字段说明：

- `krea2_turbo` 的文本编码器字段是 `clip`（不是 `encoder`）；顶层校验器对 `krea2_turbo` 只接受 `unet`、`clip`、`vae`。
- 图片 SeedVR2 图读取 `upscale_image`，视频超分与 `seedvr2_upscale` 就绪检查读取 `upscale_video`。**两组请保持指向同一对文件**，否则就绪状态与实际执行可能不一致。
- `upscale_video_fast.model` 是 ESRGAN 超分模型；RIFE 补帧文件名 `rife_v4.26.safetensors` 固定在 `server/graphs/builders.mjs` 中。
- `vosr2_image.bundle` 用于就绪检查，默认 `VOSR2`；除非你的 VOSR 节点要求别的包名，否则不要修改。
- 可用 `STAGEDESK_MODEL_CONFIG` 指向其它 JSON 文件。网关在若干默认路径查找中使用 `COMFYUI_ROOT`（未设置时回退 `<仓库>/ComfyUI`）；`COMFYUI_URL` 必须指向正在运行的 ComfyUI API。

重启后检查就绪状态：

```sh
curl http://127.0.0.1:3308/api/models
```

返回中的 `catalog` 数组会为每个模型给出 `available` 与 `missing_weights`，`routes` 按工具分组。某条路线不可用只会禁用自身，其它已装路线与画布仍可正常使用。

## 3. 单 GPU 串行防爆架构

### 3.1 持久化队列（`server/aigc.mjs`）

- 任务状态写入 SQLite（默认 `data/state/assets.sqlite`，可用 `AIGC_DB_FILE` 覆盖）。调度器每 5 秒轮询一次，入队或任务结束时也会立即唤醒。
- 领取任务使用事务（`BEGIN IMMEDIATE`）。同一时刻只允许**一个** GPU 任务活跃：状态为 `submitting` / `running` / `persisting`，或状态为 `queued` / `unknown` 但已有 `prompt_id` 的行都算活跃。存在活跃任务，或 ComfyUI `/queue` 中仍有运行 / 等待项（通过 `isGpuBusy` 检查）时，不会领取新任务。
- 排序规则为优先级降序、创建时间升序、任务 ID 升序，即带优先级的 FIFO。内部优先级：普通 `0`、流水线后续 `50`、单镜收口（音频 / 超分）`75`、导演紧急 `90`、质检重抽 `100`；API 接受 `0–200` 的整数。
- **模型族切换自动 `/free`。** 在非视频任务之后进入 `generate_video`，或在没有前序任务 / 前序任务为 `generate_video` 时进入 `add_video_audio`，网关会请求 ComfyUI 卸载模型并释放显存（`/free`，带 `unload_models` 与 `free_memory`）。本地 TTS 开始前同样会释放 ComfyUI 显存。
- **崩溃恢复绝不盲目重提。** 每个提交给 ComfyUI 的提示词都带 `client_id = aigc-<job_id>`。网关重启后，对没有 `prompt_id` 的 `submitting` 任务，会用该 client ID 搜索 ComfyUI `/queue`、`/history` 以及该任务专属的输出文件名；找到证据就接管。若超过 5 分钟仍无证据，任务以 `DISPATCH_OUTCOME_UNKNOWN_AFTER_RESTART; no Comfy queue/history/output evidence; never resubmitted` 失败。
- **定向取消。** 尚未提交的排队任务会通过原子更新取消。已提交任务会调用本机 ComfyUI 的 `/api/jobs/<prompt_id>/cancel`（代码预期该端点只中断或删除指定的 prompt），随后连续两次确认目标已从 `/queue` 消失，才记录为 `cancelled`。若提供方未确认，网关返回 `CANCEL_NOT_CONFIRMED`，不会退化为全局中断去误杀其它任务。
- 本地媒体任务（`generate_speech`、`mux_video_audio`）通过子进程执行，超时 180 秒并支持中止；它们同样占用唯一的 GPU 槽位。

### 3.2 `GpuLeaseManager`（`server/gpu-lease.mjs`）

`GpuLeaseManager` 通过 Promise 链（`switchLock`）串行化 GPU 所有权交接：

- `acquireForComfy({ freeComfy })`：等待受管 LLM 的活跃请求排空；若正在跟踪或检测到受管 LLM 则先停止；尽力调用 ComfyUI `/free`；把所有者记为 `comfy`。
- `acquireForLocalLlm()`：ComfyUI 或 TTS 占用 GPU 时返回 `{ acquired: false, reason: 'GPU_BUSY' }`；否则按需启动受管 LLM，统计并发使用者，并在空闲计时结束后停止。辅助函数 `isManagedLocalLlm()` 只把回环地址的 `8316` 端口视为受管。
- `acquireForTts()`：等待受管 LLM 活跃请求排空，停止已跟踪 / 检测到的 LLM，尽力释放 ComfyUI 显存后独占 GPU，直到 `release('tts')`。
- `reconcileStartup()` 在启动时清理孤立的受管 LLM；`shutdown()` 会等待活跃 LLM 请求结束后再停止。

**开源网关的实际接线：** `server/server.mjs` 创建 `GpuLeaseManager` 时只传入 `freeComfy`（调用 ComfyUI `/free`）与 `isGpuBusy`，**没有**传入 `startLlm` / `stopLlm` / `detectLlmRunning`，默认服务也没有把 `ensureLocalLlm` 传给提供方或导演。在当前开源版本中，开箱即用的是 ComfyUI / TTS 交接、`/free` 以及“单活跃任务”串行；自动启停本地 LLM 进程属于集成钩子，测试通过注入配置好的 `GpuLeaseManager` 演示了完整用法（见 `server/test-core-safety.mjs` 与 `server/server.mjs` 的 `createGateway({ gpuLease })`）。

**对 8GB 笔记本的实际建议：** 如果你自己运行本地 LLM（例如监听 `8316`），在生成视频前不要让它常驻显存。可以手动停止它、改用 DeepSeek 等云端导演端点，或在你自己的部署中接入 GPU 租约回调。

### 3.3 为什么比多开 ComfyUI 标签页更稳

同时开多个标签页或直接向 ComfyUI 提交多条提示词，会让 ComfyUI 自己的队列同时持有多套工作流，每套都试图保留模型与潜变量；在 8GB 上会造成反复卸载加载模型与 OOM。StageDesk 的做法是一次只放行一个 GPU 任务，在模型族切换时释放显存，网关重启后不重复提交，并且只取消指定 prompt。请让网关与 ComfyUI 成为这张显卡的唯一生产者，不要在 StageDesk 任务运行时又手动向同一个 ComfyUI 提交任务。

## 4. 显存优化与避坑

### 4.1 VAE 分块解码

内置 Wan 计算图使用 ComfyUI 的 `VAEDecodeTiled`，参数为：

```text
tile_size: 1024, overlap: 64, temporal_size: 256, temporal_overlap: 8
```

SeedVR2 图同样使用分块编解码（视频：`encode_tile_size: 1024`、`decode_tile_size: 768`，重叠 128）；VOSR2 使用 `vae_tile_size: 1024`、`vae_tile_overlap: 32`。

这些是 `server/graphs/builders.mjs` 里的计算图参数，**不是** `config/models.local.json` 的字段。如果你维护 fork 或自定义 ComfyUI 工作流且仍在解码阶段 OOM，可以把空间分块降到 `tile_size: 512, overlap: 64`，这是常见的保守调整；请把 `temporal_size` 保持在 256（配合较小的 `temporal_overlap`），不要把时间分块压得过小，否则容易出现分块间闪烁。

### 4.2 分辨率与步数梯度

图片尺寸在 `server/stage2-router.mjs` 中按画幅固定：

| 画幅 | 图片尺寸 |
| --- | --- |
| `1:1` | 1280 × 1280 |
| `3:4` | 960 × 1280 |
| `9:16` | 896 × 1600 |
| `16:9` | 1600 × 896 |

各模型采样步数：Krea 2 Turbo `8` 步（CFG 1，euler/simple）；Qwen Image 2.1 `fast` 12 / `standard` 16 / `hd` 20 步（CFG 1，euler/simple）；Z-Image Turbo `8` 步；FLUX.2 Klein 标准 `4` 步，改图画质缩放为 fast `3` / hd `6`（Flux2Scheduler）。

视频尺寸与步数：

| 规格 | 360p | 480p | 720p |
| --- | --- | --- | --- |
| `16:9` | 608 × 352 | 864 × 480 | 1280 × 720 |
| `9:16` | 352 × 608 | 480 × 864 | 720 × 1280 |
| `1:1` | 464 × 464 | 640 × 640 | 960 × 960 |
| `3:4` | 416 × 544 | 576 × 768 | 816 × 1088 |

- Wan 路线为 16 fps，支持 `3.5`、`5` 或 `7` 秒（帧数满足 `4n + 1`）。
- `wan22_cinema_i2v`：标准 `12` 步（高噪 4 + 低噪 8）或高精 `16` 步（高噪 6 + 低噪 10）；快速模式 `6` 步。`wan22_fun_control`：`8` 步（高噪 3 + 低噪 5）或快速 `6` 步。`wan22_fun_camera`：`8` 步（高噪 3 + 低噪 5）或快速 `6` 步。`wan22_s2v`：`6` 步或快速 `4` 步，帧数由台词音频决定。
- 在 8GB 上建议先用 **480p**、**3.5–5 秒**、标准画质、一次一个任务；只有在你自己的驱动与权重组合下确认有余量后再尝试 720p，否则先生成 480p 再用 2× 超分收尾。

### 4.3 借助 LoRA 轻量加速

- Wan 两段权重已经内置 LightX2V 4 步 LoRA 对。标准（非 `fast`）混合模式下只有低噪段加载 LoRA，高噪段保持未蒸馏、CFG 3.5 以保留动态；`fast` 模式两段都加载 LoRA 并强制 CFG 1。
- 用户安装的 LoRA 目前只接入 Krea 2 Turbo 与 Qwen Image 2.1 的文生图 / 改图计算图，且每次请求只能启用一个 LoRA。在图片模型上挂小体积 LoRA，比把整个底模换成更大的权重更省显存；详见 [自定义 LoRA 指南](CUSTOM-LORA-GUIDE.zh.md)。
- 不要在 8GB 视频管线上叠加额外 LoRA：除了当前 Wan 图不会注入用户 LoRA 外，每个额外适配器都会增加显存压力。

### 4.4 OOM 排错清单

1. **先查就绪状态。** 打开工作台或调用 `GET /api/models`，查看 `missing_weights`；文件名写错属于可用性问题，不是 OOM。
2. **查看 ComfyUI 日志**，确认最后分配显存的是加载器还是采样器：解码时 OOM 指向 VAE 分块，采样时 OOM 指向模型体积或分辨率。
3. **一次只降一个变量：** 分辨率（480p → 360p）、时长（7s → 5s → 3.5s）、画质（hd → standard）或批量数量（8 → 1）。
4. **把最重的权重换成更小量化：** 修改 `config/models.local.json`（例如高噪 Q5_K_M → Q4_K_M）并重启网关，改前先确认文件确实在 ComfyUI 中。
5. **VAE 保持 FP16 / BF16**，并避免同时加载两份模型。StageDesk 生成期间不要另开 ComfyUI 进程或手动提交。
6. **释放其它 GPU 占用：** 开启硬件加速的浏览器、游戏、其它 AI 工具，以及常驻的本地 LLM。注意默认网关不会替你停止外部 LLM 进程。
7. **检查注意力后端与 ComfyUI 启动参数。** Wan 电影精修图注释说明它依赖 ComfyUI 全局 `--use-sage-attention` 选项且不强制 INT8 覆盖；低显存模式等其它参数会改变速度与内存，请在本机实测。
8. **修改权重覆盖或节点包后重启 ComfyUI 与网关。** `config/models.local.json` 只在网关启动时读取。
9. **拆开流程：** 先生成 480p 成片，再单独排入 Nomos 2× 或 SeedVR2 超分任务。超分始终排在生成任务之后串行执行，绝不并发。

## 5. 已验证边界

- 仓库的 `npm run verify` 覆盖单元 / 集成测试、类型检查与构建，不运行模型推理，也不测量显存。
- 本指南中出现的环境变量、配置键、端口与权重槽位均可在上方链接的源码中查到。`tile_size: 512` 等数值已明确标注为手动修改计算图的建议，而非内置设置。
- 本地 TTS 依赖未内置的 `server/scripts/qwen_tts_worker.py` 与 Python 环境；音频 / 视频合流依赖 `FFMPEG_PATH` 或 `PATH` 中的 FFmpeg。
