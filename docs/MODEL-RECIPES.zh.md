# 模型接入与导演配置

[English](MODEL-RECIPES.md) · [返回首页](../README.zh.md) · [8GB 显存实战指南](8GB-VRAM-PLAYBOOK.zh.md) · [自定义 LoRA 指南](CUSTOM-LORA-GUIDE.zh.md)

StageDesk 不内置 ComfyUI、模型权重或 LoRA 文件。本指南列出每条模型路线在 ComfyUI 中需要什么、网关如何判定路线可用，以及如何把 AI 导演接到 OpenAI 兼容端点。

本文所有内容都可以**按需安装**。缺少某套节点或某个权重只会让对应管线标为不可用（`GET /api/models` 中的 `missing_weights`），其它已装管线与画布仍可正常使用。

## 1. ComfyUI 准备

1. 自行安装 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 并启动，通常位于 `http://127.0.0.1:8188`。如监听在别处请修改 `COMFYUI_URL`；若希望 `npm run lora:install` 复制权重或使用默认模型路径查找，请设置 `COMFYUI_ROOT` 为安装根目录。
2. 安装仓库自带的自研节点：

   ```sh
   cp -r comfy-node/ComfyUI-StageDesk-Tools <path-to-ComfyUI>/custom_nodes/ComfyUI-StageDesk-Tools
   ```

   重启 ComfyUI。该节点包会导入 `comfy_extras.nodes_camera_trajectory` 与 `comfy_extras.nodes_wan`，因此需要较新的 ComfyUI；旧版本会在导入阶段失败，节点不会出现。
3. 从官方或合法渠道下载权重并放到 ComfyUI 识别的位置（见 §2 槽位表）。若文件名与默认值不同，在 `config/models.local.json` 中覆盖（见 [8GB 实战指南](8GB-VRAM-PLAYBOOK.zh.md#23-不改源码覆盖权重文件名)）。
4. 按需安装下表对应的第三方节点包。重启 ComfyUI 后，打开工作台或调用 `GET /api/models` 查看加载结果。

### 1.1 内置自研节点（`comfy-node/ComfyUI-StageDesk-Tools`）

分类：`StageDesk/Wan`。

| 节点类 | 显示名 | 作用 |
| --- | --- | --- |
| `Stage3DCameraEmbedding` | Stage3D Camera Embedding | 把 StageDesk 3D 舞台相机 JSON（`from`、`to`、`lookAtFrom`、`lookAtTo`、`fov` / `fovTo`、`preset`、`speed`）转换为 Wan 相机嵌入，输出适配 `width` × `height` × `length`（`length = 4n + 1`），环绕预设会插值方位角与半径。 |
| `WanSequentialCFGPatch` | Wan Sequential CFG Patch (8GB Safe) | 修改 ComfyUI 的条件批计算，让正 / 负条件依次计算而非同时驻留，降低峰值显存。 |
| `Wan22FunControlStartImageToVideo` | Wan 2.2 Fun Control (First/Last Frames) | 在 Wan 2.2 Fun Control 条件基础上支持可选首帧、尾帧、单张外观参考图与控制视频，可锁定首尾帧。 |
| `WanCameraFirstLastToVideo` | Wan Camera First/Last Frame to Video | 在相机条件下同时支持首帧与尾帧。 |
| `Wan22MotionImageToVideo` | Wan 2.2 Motion Image to Video (PainterI2V) | 对 Wan 图生视频条件施加动态幅度缩放。 |
| `Wan22CinemaSamplerAdvanced` | Wan 2.2 Cinema KSampler (Explicit Sigmas) | 接受显式 sigmas 的 `KSamplerAdvanced` 变体（用于 16 步 6 高噪 / 10 低噪电影精修调度，并在交接点固定 `0.893`）。 |
| `WanStageMemoryUnload` | Wan Stage Memory Unload (32GB Safe) | 在阶段之间（采样前、高 / 低噪之间、VAE 解码前）执行 `unload_all_models()`、垃圾回收与 `soft_empty_cache()`。 |

### 1.2 按能力划分的第三方 / 核心 ComfyUI 节点

只安装你需要的节点包即可。仓库地址会随时间变化，请以 ComfyUI 启动日志与 `GET /api/models` 的缺失提示为准；下表列出的是 StageDesk 计算图实际提交的节点**类名**：

| 能力 | 使用的 ComfyUI 节点类 |
| --- | --- |
| 核心加载 / 采样 | `UNETLoader`、`CLIPLoader`、`VAELoader`、`LoraLoaderModelOnly`、`LoadImage`、`LoadImageMask`、`KSampler`、`KSamplerAdvanced`、`VAEDecode`、`VAEDecodeTiled`、`VAEEncode`、`VAEEncodeForInpaint`、`ImageScale`、`ImageScaleToTotalPixels`、`ImageCompositeMasked`、`ImageToMask`、`MaskToImage`、`SaveImage`、`SaveVideo`、`CreateVideo`、`LoadAudio`、`CLIPTextEncode`、`ConditioningZeroOut`、`CFGGuider`、`BasicGuider`、`BasicScheduler`、`RandomNoise`、`KSamplerSelect`、`SamplerCustomAdvanced`。 |
| GGUF 权重 | `UnetLoaderGGUF`（ComfyUI-GGUF）。所有以 `.gguf` 结尾的 Wan 权重都会自动走该加载器。 |
| 视频辅助 | `VHS_LoadVideo`、`VHS_VideoInfoLoaded`、`VHS_VideoCombine`（VideoHelperSuite）。 |
| SeedVR2 超分 | `SeedVR2LoadDiTModel`、`SeedVR2LoadVAEModel`、`SeedVR2VideoUpscaler`。 |
| VOSR 2.0 超分 | `VOSR2ModelLoader`、`VOSR2Upscale`。 |
| 极速视频超分 / 补帧 | `UpscaleModelLoader`、`ImageUpscaleWithModel`、`FrameInterpolationModelLoader`、`FrameInterpolate`（模型 `rife_v4.26.safetensors`）。 |
| Qwen Image 2.1 | `TextEncodeQwenImage21`、`QwenImage21Cache`、`EmptyLatentImage`；`CLIPLoader` 需支持 `type: "qwen_image"`。 |
| Krea 2 Turbo | `CLIPLoader` 需支持 `type: "krea2"`、`EmptyLatentImage`。 |
| FLUX.2 Klein 4B | `EmptyFlux2LatentImage`、`Flux2Scheduler`、`ReferenceLatent`，以及 `SamplerCustomAdvanced` / `CFGGuider`。 |
| Z-Image Turbo | `EmptySD3LatentImage`、`ModelSamplingAuraFlow`；`CLIPLoader` 类型 `"lumina2"`（设备 `"cpu"`）。 |
| Wan 2.2 核心 | `WanImageToVideo`、`WanSoundImageToVideo`、`ModelSamplingSD3`、`ModelAttentionBackend`、`AudioEncoderLoader`、`AudioEncoderEncode`、`ManualSigmas`；文本编码器类型 `"wan"`。 |
| Wan 2.2 运镜 | `WanCameraImageToVideo`，加上自研的 `Stage3DCameraEmbedding` / `WanCameraFirstLastToVideo`，以及使用内置预设名时所需的 ComfyUI `WanCameraEmbedding`。 |
| Wan 2.2 Fun Control | ComfyUI 的 `Wan22FunControlToVideo` 与自研的 `Wan22FunControlStartImageToVideo`。 |
| MiniMax H3（实验） | `MiniMaxH3ImageToVideo`、`MiniMaxH3SigmaShift`、`SpectrumApplyMiniMaxH3`、`ClipProjApply`。 |
| MMAudio 44 kHz | `MMAudioModelLoader`、`MMAudioFeatureUtilsLoader`、`MMAudioSampler`。 |

## 2. 管线与权重槽位对照

所有模型覆盖都写在 `config/models.local.json`（或 `STAGEDESK_MODEL_CONFIG`）。组名与字段名会被严格校验；未知键会导致网关无法启动，`_comment` 键会被忽略。下表默认文件名来自 `server/models/registry.mjs` 与 `config/models.example.json`。

### 2.1 生图与改图

| 模型 ID | 管线 ID | 配置组 → 字段 | 默认权重 | 说明 |
| --- | --- | --- | --- | --- |
| `krea2_turbo`（选择器中隐藏，API / 历史仍可用） | `krea` | `krea2_turbo` → `unet`、`clip`、`vae` | `krea2_turbo_fp8_scaled.safetensors`、`qwen3vl_4b_fp8_scaled.safetensors`、`qwen_image_vae.safetensors` | 8 步，CFG 1，euler/simple。支持单个用户 LoRA，不支持参考图。 |
| `qwen21_stock_t2i` | `qwen21_t2i` | `qwen21_image` → `unet`、`clip_stock`、`vae` | `qwen_image_2.1_int8_convrot.safetensors`、`qwen3vl_8b_w4a8.safetensors`、`qwen_image_2.1_vae_bf16.safetensors` | fast / standard / hd 对应 12 / 16 / 20 步，CFG 1。通过 `TextEncodeQwenImage21` + `QwenImage21Cache` 支持最多 6 张参考图。支持单个用户 LoRA。 |
| `z_image_turbo`（Beta） | `z_image` | `generate_image` → `unet`、`clip`、`vae` | `z_image_turbo_nvfp4.safetensors`、`qwen3_4b_z_image_bf16.safetensors`、`ae.safetensors` | 8 步，CFG 1，`res_multistep`/simple，`ModelSamplingAuraFlow` shift 3。不支持 LoRA。 |
| `qwen21_stock_edit` | `qwen21_edit` | `qwen21_image` → `unet`、`clip_stock`、`vae` | 同 Qwen 2.1 文生图 | 12 / 16 / 20 步。源图缩放到目标尺寸后经 `TextEncodeQwenImage21` 条件化。支持单个用户 LoRA。 |
| `flux_klein_4b`（Beta） | `klein_edit` 或 `klein_mask_edit` | `edit_image` → `unet`、`clip_stock`、`vae` | `flux-2-klein-4b-fp8.safetensors`、`qwen_3_4b.safetensors`、`flux2-vae.safetensors` | 整图或蒙版局部重绘（`ImageScaleToTotalPixels` 1 MP、`VAEEncodeForInpaint` `grow_mask_by: 6`、`ImageCompositeMasked`）。步数随画质变化（fast 3 / standard 4 / hd 6）。未接入用户 LoRA。 |

### 2.2 视频、运镜与对口型

| 模型 ID | 管线 ID | 配置组 → 字段 | 默认权重 | 说明 |
| --- | --- | --- | --- | --- |
| `wan22_cinema_i2v`（默认视频） | `wan22_cinema` | `wan22_cinema` → `unet_high`、`unet_low`、`lora_high`、`lora_low`、`clip`、`vae` | `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf`、`Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4.safetensors`、`wan2.2_i2v_lightx2v_4steps_lora_v1_high_noise.safetensors`、`Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4-r64-lora.safetensors`、`umt5_xxl_int8_convrot.safetensors`、`wan_2.1_vae.safetensors` | 16 fps 两段混合流。标准 12 步 = 高噪 4 步（未蒸馏，CFG 3.5，不挂高噪 LoRA）+ 低噪 8 步（LightX2V，CFG 1）。高精 16 步 = 6 + 10，并切换到 `Wan22CinemaSamplerAdvanced` + `ManualSigmas`（交接 `handoffSigma 0.893`）。快速 6 步两段都挂 LoRA、CFG 1。动态幅度 > 1.0 时使用 `Wan22MotionImageToVideo`。 |
| `wan22_fun_control` | `wan22_fun_control` | `wan22_fun_control` → 同上字段 | `Wan2.2-Fun-A14B-Control_HighNoise-Q4_K_M.gguf`、`...LowNoise-Q4_K_M.gguf`、LightX2V 高 / 低噪 LoRA、`umt5_xxl_int8_convrot.safetensors`、`wan_2.1_vae.safetensors` | 必须提供控制视频素材（例如 3D 舞台烘焙的 OpenPose 或深度视频）。可选首帧、尾帧与单张外观参考图。8 步（3 高 + 5 低）或快速 6 步。3.5 / 5 / 7 秒。 |
| `wan22_fun_camera` | `wan22_fun_camera` | `wan22_fun_camera` → 同上字段 | `wan2.2_fun_camera_high_noise_14B_fp8_scaled.safetensors`、`...low_noise...fp8_scaled.safetensors`、LightX2V 高 / 低噪 LoRA、UMT5 INT8、Wan 2.1 VAE | 必须提供首帧，以及 `camera_spec`（StageDesk 舞台轨迹 → `Stage3DCameraEmbedding`）或相机预设名（`WanCameraEmbedding`；内置如 `Static`、`Pan Left`、`Zoom In`，也支持 stage3d 预设名）。提供尾帧时切换到 `WanCameraFirstLastToVideo`。8 步（3 + 5）或快速 6 步。3.5 / 5 / 7 秒。 |
| `wan22_s2v` | `wan22_s2v` | `wan22_s2v` → `unet`、`lora_fast`、`audio_encoder`、`clip`、`vae` | `wan2.2_s2v_14B_fp8_scaled.safetensors`、`wan2.2_t2v_lightx2v_4steps_lora_v1.1_low_noise.safetensors`、`wav2vec2_large_english_fp16.safetensors`、`umt5_xxl_int8_convrot.safetensors`、`wan_2.1_vae.safetensors` | 必须提供首帧图片与台词音频。16 fps；帧长由音频时长推导（限制在 33–113 帧，满足 `4n + 1`）。6 步或快速 4 步。通过 `VHS_VideoCombine` 把源音频合入输出。 |
| `wan22_i2v_lightning`（隐藏旧路线） | `wan22_i2v` | `wan22_video` → `unet_high`、`unet_low`、`lora_high`、`lora_low`、`clip`、`vae` | `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-high-nvfp4.safetensors`、`...low-nvfp4.safetensors`、对应 NVFP4 r64 LoRA、UMT5 INT8、Wan 2.1 VAE | 4 步，CFG 1。使用 `ModelAttentionBackend`（`comfy kitchen attention`）。保留用于历史任务与高级用途。 |
| `minimax_h3_standard`（隐藏 Beta） | `minimax_h3_video` | `generate_video` → `unet`、`clip_stock`、`vae`、`projection` | `minimax_h3_fl2va_pruned_w4a8_mixed.safetensors`、`qwen3vl_4b_int8_convrot.safetensors`、`minimax_h3_video_vae_int8_convrot.safetensors`、`mmh3-4b-ClipProj-v3-mlp.safetensors` | 实验性。需要 `MiniMaxH3ImageToVideo`、`MiniMaxH3SigmaShift`、`SpectrumApplyMiniMaxH3`、`ClipProjApply`。9 步。 |

### 2.3 超分

| 模型 ID | 管线 ID | 配置组 → 字段 | 默认权重 | 说明 |
| --- | --- | --- | --- | --- |
| `vosr2_image` | `vosr2_image` | `vosr2_image` → `bundle` | `VOSR2` | 通过 `VOSR2ModelLoader` / `VOSR2Upscale` 做 2× 或 4× 图片超分。计算图使用 `VOSR2Upscale`，`color_alignment: wavelet`，`tile_size: 0`、`tile_overlap: 32`、`vae_tile_size: 1024`、`vae_tile_overlap: 32`。保持 `bundle` 为 `VOSR2`。 |
| `seedvr2_upscale` | `seedvr2_video`（图片与视频） | `upscale_image` / `upscale_video` → `dit`、`vae` | `seedvr2_ema_3b-Q4_K_M.gguf`、`ema_vae_fp16.safetensors` | DiT 使用 `blocks_to_swap: 32`、`swap_io_components: true` 与 CPU offload。图片目标 1024（2×）或 2048（4×）；视频目标 720（2×）或 1440（4×），batch 5，`temporal_overlap: 0`。两个配置组请保持一致。 |
| `nomos2x_video` | `nomos2x_video` | `upscale_video_fast` → `model` | `2xNomosUni_esrgan_multijpg.safetensors` | 通过 `UpscaleModelLoader` + `ImageUpscaleWithModel` 做逐帧 GPU 超分；4× 会连续应用两次模型。可选 RIFE 补帧（`FrameInterpolationModelLoader` + `FrameInterpolate`，模型 `rife_v4.26.safetensors`，文件名固定在源码中）提升输出帧率。 |

### 2.4 音频与台词

| 模型 ID / 工具 | 管线 ID | 配置组 → 字段 | 默认权重 | 说明 |
| --- | --- | --- | --- | --- |
| `mmaudio_v2a` | `mmaudio_v2a` | `video_audio` → `model`、`vae`、`synchformer`、`clip` | `mmaudio_large_44k_v2_fp16.safetensors`、`mmaudio_vae_44k_fp16.safetensors`、`mmaudio_synchformer_fp16.safetensors`、`apple_DFN5B-CLIP-ViT-H-14-384_fp16.safetensors` | 为视频添加同步音效 / 环境声。44.1 kHz，25 步，CFG 4.5；提示词建议使用英文。使用 `MMAudioModelLoader`、`MMAudioFeatureUtilsLoader`、`MMAudioSampler`、`VHS_LoadVideo`、`VHS_VideoCombine`。 |
| `qwen3_tts` | `qwen3_tts` | `qwen3_tts` → `voice_design_dir`、`voice_clone_dir`、`models_subdir` | `Qwen3-TTS-12Hz-1.7B-VoiceDesign`、`Qwen3-TTS-12Hz-1.7B-Base`、`qwen_tts` | **本地工作脚本未内置**，见 §2.5。 |
| `video_audio_mux` | `video_audio_mux` | 无 | FFmpeg | 本地 FFmpeg 任务（`mux_video_audio`）：直接复制视频流，把台词音轨与可选环境音视频音轨混合（`ambience_volume_db` 默认 `-14`），以 AAC 192 kbps 编码并加 `+faststart`。需要 `FFMPEG_PATH` 或 `PATH` 中的 `ffmpeg`；若提供环境音视频，则它必须真的包含音轨。 |

### 2.5 Qwen3-TTS 本地脚本边界

`generate_speech` 不会调用 ComfyUI，而是启动：

```text
<QWEN_TTS_PYTHON> server/scripts/qwen_tts_worker.py --request <request.json>
```

- `QWEN_TTS_PYTHON` 默认 `<COMFYUI_ROOT 或仓库>/QwenTTS.venv/Scripts/python.exe`（Windows venv 路径）。Linux / macOS 请显式设置。
- **`server/scripts/qwen_tts_worker.py` 与 Python 虚拟环境不在本仓库中。** 缺少时会就绪检查会在 `runtime:QwenTTS.venv/Scripts/python.exe`（或 `models/qwen_tts/<voice_design_dir|voice_clone_dir>/model.safetensors`）中报告缺失，Qwen3-TTS 显示不可用。
- `server/local-media-jobs.mjs` 期望的脚本契约：读取 JSON 请求（`mode` 为 `voice_design` 或 `voice_clone`，以及 `model_dir`、`text`、`language`、`instruct`、`ref_audio_path`、`ref_text`、`output_path`），并在最后一行输出 JSON：`{ "ok": true, "output_path": "<同一路径>", "sample_rate": 24000, "duration_sec": <正数> }`。输出音频必须为 24 kHz。

## 3. 就绪检查

`GET /api/models`（工作台也会展示）会调用 ComfyUI `GET /object_info`，并逐项评估 `server/models/registry.mjs` 中的目录条目：

- 权重名会对照 ComfyUI 各加载器返回的可选项检查：`UNETLoader`、`UnetLoaderGGUF`、`LoraLoaderModelOnly`、`CLIPLoader`、`VAELoader`、`UpscaleModelLoader`、`SeedVR2LoadDiTModel`、`SeedVR2LoadVAEModel`、`ClipProjApply`、`MMAudioModelLoader`、`AudioEncoderLoader`。
- 所需节点类按是否出现在 `/object_info` 中检查；缺失项以 `node:<类名>` 出现在 `missing_weights` 中。
- `mux_video_audio` 需要 FFmpeg（`FFMPEG_PATH` 或 `PATH` 中的 `ffmpeg`）；`qwen3_tts` 需要 Python 可执行文件与两个 `model.safetensors`；`vosr2_image` 需要 `bundle` 名称与 `VOSR2ModelLoader`。
- ComfyUI 不可达时，`/api/models` 返回 `COMFY_UNAVAILABLE`，并附带基于空 ComfyUI 信息计算的全缺失目录；工作台仍可使用。
- 更改文件名、安装节点包或下载权重后，请按需重启 ComfyUI / 网关并重新检查 `/api/models`。

## 4. AI 导演（OpenAI 兼容 API）

### 4.1 配置存放位置

画布导演在导演抽屉的**模型连接**面板中配置（API Key、Base URL、保存 / 测试按钮，以及模型档位、推理强度、自动执行、托管模式、视觉自动注释与当前风格技能）。相同设置也可通过 HTTP 读写：

| 端点 | 作用 |
| --- | --- |
| `GET /api/canvas-agent/config` | 公共配置：是否已存 Key、脱敏 Key、Base URL、模型、推理强度、自动执行、托管模式、视觉注释、风格技能与可用模型档位。 |
| `PUT /api/canvas-agent/config` | 更新允许字段：`base_url`、`model`、`reasoning_effort`、`auto_execute`、`autopilot_mode`、`vision_auto_caption`、`api_key`、`active_style_skill`。修改 Base URL 的源站会清空已保存的 API Key。 |
| `POST /api/canvas-agent/test` | 发送极小测试请求（“请只回复 OK。”），超时 15 秒，最多 64 token。 |
| `POST /api/canvases/<id>/agent/dispatch` | 派发任务（Server-Sent Events，见 [CrewDesk 联动指南](CREWDESK-INTEGRATION.zh.md#3-该契约背后的-stagedesk-真实端点)）。 |

设置持久化在 `data/state/canvas-agent-config.json`（API Key 以明文保存）。启动时的环境变量默认值：`DIRECTOR_BASE_URL`（默认 `https://api.deepseek.com/v1`）、`DIRECTOR_MODEL`（默认 `deepseek-flash`）、`DIRECTOR_API_KEY`（界面未保存 Key 时回退使用；若 Base URL 源站等于默认 DeepSeek 源站，也会回退使用 `DEEPSEEK_API_KEY`）。`npm start`、`npm run dev`、`npm run lora:*`、远程代理和两个 `.cmd` 启动器会自动读取项目根目录的 `.env`（如有）。Shell 已设置的值优先，包括空字符串。在 Shell 设置 `STAGEDESK_SKIP_DOTENV=1` 可关闭自动加载。仍兼容显式 `node --env-file=.env`。

### 4.2 已支持的导演档位

界面与校验器只接受两个模型档位 ID（`server/canvas-agent/config-store.mjs` 中的 `MODELS`）：

| 档位 ID | 显示名 | 视觉 | 推理强度 | 实际请求端点与模型 |
| --- | --- | --- | --- | --- |
| `deepseek-flash` | DeepSeek-V4.1-Flash | 支持 | `none`、`low`、`high`、`max` | 向 `<base_url>/chat/completions` 发送 `model: "deepseek-flash"`、`Authorization: Bearer <api_key>`、`reasoning_effort` 与 `thinking` 标志；强度为 `none` 时附 `temperature: 0.3`。默认 Base URL `https://api.deepseek.com/v1`。 |
| `local-qwen` | 本地 Qwen3.6 | 不支持 | 仅 `none` | 向 `<QWEN_BASE_URL>/chat/completions`（默认 `http://127.0.0.1:8316/v1`）发送 `model: <QWEN_MODEL>`（默认 `qwen3.6`），**不带 Authorization 头**，附 `temperature: 0.3` 与 `chat_template_kwargs: { enable_thinking: false }`。 |

保存的导演 Base URL 规则：任意主机允许 `https://`；`http://` 只允许 `localhost`、`127.0.0.1`、`[::1]`；拒绝凭据、查询串、哈希与非 http(s) 协议。请求使用 `redirect: "error"`，开启推理时超时 180 秒（`none` 为 90 秒）。

两个档位都会携带工具定义（`emit_canvas_plan`、`search_canvas_nodes`、`inspect_nodes` 等），因此本地模型需要支持 OpenAI 风格的函数 / 工具调用，才能可靠驱动画布。

### 4.3 DeepSeek 接入

1. 选择 `deepseek-flash` 档位，Base URL 保持 `https://api.deepseek.com/v1`（或你的兼容中转地址），在连接面板粘贴 API Key（或设置 `DIRECTOR_API_KEY` / `DEEPSEEK_API_KEY`）。
2. 保存并点击**测试连接**（`POST /api/canvas-agent/test`）。
3. 选择推理强度。未配置 API Key 或档位为 `local-qwen` 时视觉质检会跳过；自动注释需要开启 `vision_auto_caption` 并配置 API Key。两者都会使用已配置的 Base URL / Key、以模型 ID `deepseek-flash` 发起请求。

### 4.4 本地 OpenAI 兼容服务（Ollama、llama.cpp、vLLM、LM Studio）

在环境变量（或根目录 `.env`）中设置 `QWEN_BASE_URL` 与 `QWEN_MODEL`，重启网关，然后在导演连接面板选择 `local-qwen` 档位。`local-qwen` 不发送 API Key，因此服务端必须接受无鉴权的本地请求。

| 服务 | 常见 OpenAI 兼容 Base URL | `QWEN_MODEL` 填写 | 说明 |
| --- | --- | --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` | Ollama / `GET /v1/models` 显示的标签（你拉取的模型） | 使用支持工具调用的模型来执行导演计划。 |
| llama.cpp（`llama-server`） | `http://127.0.0.1:8080/v1` | `/v1/models` 报告的模型名（或服务端接受的任意值） | 以 OpenAI 兼容聊天端点启动；默认端口取决于启动参数。 |
| vLLM（OpenAI server） | `http://127.0.0.1:8000/v1` | `/v1/models` 返回的模型 ID | 若模型默认未开启工具调用，请加上 `--enable-auto-tool-choice` 与对应工具解析器。 |
| LM Studio | `http://127.0.0.1:1234/v1` | LM Studio 中加载的模型标识 | 加载支持工具调用的聊天模型并启动本地服务器。 |

说明：

- 表中端口是各项目的常见默认值；请以该服务自己的 `/v1/models` 与文档为准。你的服务暴露的任何回环 HTTP 或远程 URL 都可以作为 `QWEN_BASE_URL`。
- `QWEN_PROVIDER_MODE` 控制独立的工作台聊天提供方（`GET /api/providers` 中的 `qwen`）：`auto`（默认）、`mock`、`offline` 或 `not_ready`。`LOCAL_LLM_HEALTH_TIMEOUT_MS` 默认 8000 毫秒。
- 本地 `qwen` 提供方与视频提示词规划器也使用 `QWEN_BASE_URL` / `QWEN_MODEL`。`POST /api/video-chain/plan-prompts` 最多等待 7 秒，模型忙或不可用时会回退到确定性的提示词切分。
- 8GB 笔记本上，视频生成期间不要让本地 LLM 常驻显存。默认网关的 GPU 租约不会替你启停外部 LLM 进程（见 [8GB 实战指南](8GB-VRAM-PLAYBOOK.zh.md#32-gpuleasemanagerservergpu-leasemjs)）。

### 4.5 OpenAI 及其它需要鉴权的远程端点

在 v0.1 中，直接使用 OpenAI 官方 API **不受开箱支持**，原因有两点（均已核对源码）：

- `deepseek-flash` 档位始终发送模型 ID `deepseek-flash`，OpenAI 官方端点会拒绝该模型名。
- `local-qwen` 档位不发送 `Authorization` 头且禁用了视觉，无法通过 OpenAI 或其它要求 Bearer 鉴权的远程端点认证。

可行的做法：

1. **在前面加一层本地 OpenAI 兼容网关 / 代理**（例如 LiteLLM 一类代理），由它注入服务商的 `Authorization` 头，并把本地端点收到的模型名映射到你选择的模型。把 `QWEN_BASE_URL` 指向这个本地代理，`QWEN_MODEL` 设为代理暴露的模型 ID，在导演中选择 `local-qwen`。
2. **使用接受模型 ID `deepseek-flash` 的 OpenAI 兼容中转**：保留 `deepseek-flash` 档位，把 Base URL 设为该中转的 HTTPS `/v1` 地址；只有该中转能为注释 / 质检请求提供 `deepseek-flash` 视觉模型时，视觉功能才可用。
3. **扩展源码**：在 `server/canvas-agent/config-store.mjs` 的 `MODELS` 中增加档位，在 `server/canvas-agent/deepseek-client.mjs` 的 `requestBody()` 中放行其模型 ID 并处理鉴权头，然后重新运行 `npm run verify`。这属于代码改动，仓库现有测试不覆盖这些新增提供方。

## 5. 已验证边界

- 本指南中的环境变量名、端点、节点类名、配置组 / 字段与默认文件名均已对照 `server/models/registry.mjs`、`server/graphs/builders.mjs`、`server/canvas-agent/config-store.mjs`、`server/canvas-agent/deepseek-client.mjs`、`server/canvas-agent/router.mjs`、`server/canvas-agent/vision-qc.mjs`、`server/canvas-agent/vision-captioner.mjs`、`server/local-media-jobs.mjs` 与 `comfy-node/ComfyUI-StageDesk-Tools/__init__.py` 核对。
- `npm run verify` 不会运行 ComfyUI、下载权重或调用任何 LLM 提供方；运行时显示的就绪状态才是你本机安装情况的准确依据。
- Qwen3-TTS 工作脚本未内置，FFmpeg / ffprobe 为外部依赖；直接访问需要鉴权的 OpenAI 需要按 §4.5 使用代理或修改源码。
