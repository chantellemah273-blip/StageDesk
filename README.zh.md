# StageDesk

[English](README.md) | 简体中文 · [指南](#指南) · [安全说明](SECURITY.zh.md) · [参与贡献](CONTRIBUTING.zh.md)

![StageDesk 天台电影夜无限画布](docs/media/hero-zh.png)

> 天台电影夜。两把空椅子，一位迟到的观众。灯串亮起，镜头缓慢推向银幕。

**把这段剧本贴进画布导演，一键开启「托管模式」，点击发送。** 导演会拆出场景、角色和分镜，按依赖安排生成任务。配置好视觉模型后，还能检查画面、重试有问题的镜头。多镜任务完成后，FFmpeg 按顺序硬切成片。

想换个机位？在 **3D 白模舞台** 里摆好椅子，试一次推镜。沿着**无限画布**的连线回看参考图，单独重做一个镜头，或者拿起 iPad、手机接着审片。

![从导演输入、白模深度预演到移动端审片的 20 秒演示](docs/media/tour.gif)

[高清演示 · 20 秒](docs/media/tour.mp4) · [RTX 5060 笔记本 · 8GB 实战指南](docs/8GB-VRAM-PLAYBOOK.zh.md) · [手机和平板](docs/MOBILE-IPAD-REMOTE.zh.md) · [快速开始](#快速开始)

演示使用真实界面、预置画布和预渲染样片，平板与手机为浏览器模拟尺寸。没有现场调用模型或测量显存。托管制作需要配置导演模型、ComfyUI、对应节点和权重并开启真实生成。8GB 指南介绍单卡排队与量化配置，具体能跑的镜头取决于模型和分辨率。

## 四大核心优势

### 1. 无限画布与多模式创作

- 支持 `image`、`video`、`audio`、`batch_hub`、`stage3d` 五类节点，提供参考图、控制视频与音轨连线，以及 `I01`、`V01`、`A01`、`B01`、`S01` 永久短编号。
- 多模式创作：文生图、带蒙版编辑器的改图与局部重绘、图生视频、首尾帧续拍、台词配音、对口型与视频拟音。
- 批量抽卡（界面 `count` 支持 1 / 4 / 8；`POST /api/jobs` 支持 1–8）、参考图槽位（Qwen Image 2.1 最多 6 张）、画风包与提示词预设。
- 时间线编辑器支持裁剪、分割、排序与 FFmpeg 导出，另有本地无转场硬切拼接与视频尾帧提取。
- 资产库、逐资产血缘追溯（`/api/assets/:asset_id/lineage`）与受保护的项目清理。

### 2. AI 导演与 3D 白模分镜舞台

- 画布内置兼容 OpenAI Chat Completions 协议的 AI 导演：发送任务后，它会读取画布、查看参数或预览帧、规划动作，并以原子方式落盘。
- 计划校验器负责版本冲突检查、编号解析、依赖排序、级联重跑、项目记忆与只追加日志。
- 视觉质检闭环：可选的自动画面注释、带重试 / 修复的图片质检，以及面向多镜短片的 Autopilot 托管导演模式。
- 浏览器端 Three.js（WebGL2）3D 白模舞台，支持场景、角色姿态、道具、相机预设与轨迹。服务端可在 CPU 上烘焙 PNG 构图预览图以及 COCO-18 OpenPose 或灰度深度控制视频，自研节点 `Stage3DCameraEmbedding` 可把同一组相机轨迹注入 Wan 2.2 Control-Camera。

### 3. 8GB 显存笔记本实用性与 iPad / 手机无感交互

- 基于 SQLite 持久化的单 GPU FIFO 调度队列：同一时刻只运行一个 GPU 任务，支持优先级排序、定向取消、模型族切换时 `/free`，并在崩溃恢复时按 ComfyUI `client_id` 认领旧任务，绝不盲目重提。
- `GpuLeaseManager` 串行化 ComfyUI、本地 TTS 与受管本地 LLM 之间的 GPU 所有权交接（默认网关实际接入了哪些回调，详见 [8GB 实战指南](docs/8GB-VRAM-PLAYBOOK.zh.md)）。
- 默认提供量化权重名，并可通过 `config/models.local.json` 按槽位覆盖权重文件名，无需改源码即可替换 GGUF / FP8 / INT8 / W4A8 / NVFP4 权重。
- 同一套响应式界面覆盖桌面与手机 / iPad：画布指针与双指操作、iPad Safari 页面缩放拦截、可安装 PWA 壳、安全区适配、按平台选择保存 / 分享方式，以及加固的可选远程代理。

### 4. 自备模型与 LoRA

- 内置 LoRA 注册表刻意保持为空，风格、角色、光影与画质扩展权 100% 交给用户。
- `config/loras.local.json`（或 `STAGEDESK_LORA_CONFIG`）配合 `npm run lora:inspect`、`npm run lora:install`、`npm run lora:list`、`npm run lora:verify`，校验 `.safetensors` 文件头、计算 SHA-256 指纹、按需复制进 ComfyUI，且绝不修改源码。
- `config/models.local.json`（或 `STAGEDESK_MODEL_CONFIG`）可为每个模型组覆盖权重文件名。

设置 `COMFYUI_ROOT`，准备一个兼容 Qwen 的 LoRA，先检查再安装。

```sh
npm run lora:inspect -- ./ink.safetensors --base qwen21
npm run lora:install -- ./ink.safetensors --base qwen21 --id ink --name Ink
```

## 8GB 显存默认量化配方与自研节点速览

| 用途 | 默认配方 |
| --- | --- |
| 生图与改图 | Qwen Image 2.1 最多用 6 张参考图，搭配 INT8 ConvRot DiT、`qwen3vl_8b_w4a8` 和 BF16 VAE。Krea 2 Turbo 用 FP8 scaled 跑 8 步，Z-Image Turbo 用 NVFP4，FLUX.2 Klein 4B 用 FP8 做蒙版局部重绘。 |
| `wan22_cinema_i2v` | 高噪用未蒸馏的 `wan2.2_i2v_high_noise_14B_Q5_K_M.gguf`，CFG 3.5 跑 4 步，保留动态与光影。低噪用蒸馏的 `Wan2.2-I2V-A14B-Moe-Distill-Lightx2v-low-nvfp4` 配套 r64 LoRA，CFG 1 跑 8 步收细节。共用 `umt5_xxl_int8_convrot` 和 `wan_2.1_vae`。快速模式还会加载高噪 LightX2V 4 步 LoRA。 |
| 控制、运镜与对口型 | Wan 2.2 Fun Control 用双 `Q4_K_M.gguf`，Fun Camera 和 S2V 用 FP8 scaled。 |
| 后期 | SeedVR2 3B `Q4_K_M.gguf` 配合 CPU 卸载（`blocks_to_swap: 32`），另有 Nomos 2×、RIFE 4.26 和 MMAudio 44.1 kHz。 |

[7 个自研 ComfyUI 节点](comfy-node/ComfyUI-StageDesk-Tools/)分别处理显存、采样和镜头控制。

- `WanSequentialCFGPatch` 顺序计算正负条件，`WanStageMemoryUnload` 在阶段之间释放显存。
- `Wan22CinemaSamplerAdvanced` 在 16 步高精档使用显式 sigmas，高噪 6 步后在 `0.893` 交接。
- `Stage3DCameraEmbedding` 把 3D 相机轨迹送入 Wan。`WanCameraFirstLastToVideo` 与 `Wan22FunControlStartImageToVideo` 为运镜和控制视频加入首尾帧条件。
- `Wan22MotionImageToVideo` 调节动态幅度。

请自行合法获取权重，通过 `config/models.local.json` 覆盖兼容文件名。8GB 是配置目标，未实测峰值显存或速度。[8GB 手册](docs/8GB-VRAM-PLAYBOOK.zh.md) · [模型配方](docs/MODEL-RECIPES.zh.md) · [自定义 LoRA](docs/CUSTOM-LORA-GUIDE.zh.md)

## StageDesk × CrewDesk 双子星

StageDesk 是 **AI 制片厂**，[CrewDesk](https://github.com/chantellemah273-blip/CrewDesk) 是配套的 **AI 办公室**。两个项目各自独立开发、独立开源：任选其一都能单独运行，两个仓库互不内置对方。

联动后，CrewDesk 的 Bot 可以把创作任务派给 StageDesk 画布导演，跟踪生成任务，在聊天中展示制作卡与成品卡，并通过 `/#/canvas/<id>` 深链直接打开对应画布。真实 API 端点、环境变量与完整步骤见 [CrewDesk 联动指南](docs/CREWDESK-INTEGRATION.zh.md)。

## 指南

| 指南 | 内容 |
| --- | --- |
| [8GB 显存实战指南](docs/8GB-VRAM-PLAYBOOK.zh.md) | 量化选型、权重覆写、单 GPU 串行队列、VAE 分块、分辨率梯度与 OOM 排错。 |
| [自定义 LoRA 指南](docs/CUSTOM-LORA-GUIDE.zh.md) | 命令行接入流程、`.safetensors` 安全校验、注册表 Schema、兼容矩阵与当前单 LoRA 限制。 |
| [手机 / iPad 与安全远程访问](docs/MOBILE-IPAD-REMOTE.zh.md) | 局域网直连、PWA 安装、移动端手势与保存 / 分享、远程代理安全机制及脱敏 frp 示例。 |
| [CrewDesk 联动指南](docs/CREWDESK-INTEGRATION.zh.md) | 聊天派单到画布生成的完整流程、`MINIMAX_GATEWAY_URL` / `MINIMAX_STUDIO_URL`、API 端点与深链。 |
| [模型接入与导演配置](docs/MODEL-RECIPES.zh.md) | ComfyUI 节点、各管线权重槽位、就绪检查与 OpenAI 兼容导演配置。 |

全部指南均提供英文主文档（`*.md`）。

## 快速开始

环境要求：**Node.js 22 或更高版本**（Windows 上已在 Node 24 验证）与 npm。零 GPU 体验不需要 ComfyUI、模型权重或 FFmpeg；真实生成则需要它们。

### 零 GPU 快速体验（工作台 UI、无限画布、3D 白模舞台与 Mock / 离线能力）

```sh
git clone https://github.com/chantellemah273-blip/StageDesk.git
cd StageDesk
npm ci
npm --prefix web ci
npm run dev
```

打开 `http://127.0.0.1:3310`。Vite 开发服务器会把 `/api` 与 `/health` 代理到 `http://127.0.0.1:3308` 的网关。

- 网关不依赖 ComfyUI 即可启动，并内置 Mock 提供方（`mock-qwen`）。除非设置 `AIGC_ALLOW_GENERATE=1`，否则真实任务保持关闭。
- 无限画布、资产库、项目记忆、导演配置与 3D 白模视口（WebGL2）均可在浏览器中直接体验，无需任何 GPU 模型；烘焙控制视频与全部媒体处理需要 FFmpeg。
- 如需完全离线的 UI 演示，可显式开启 Mock 后端：`VITE_ALLOW_MOCK_BACKEND=1 npm run dev`（PowerShell：`$env:VITE_ALLOW_MOCK_BACKEND='1'; npm run dev`）。该开关仅用于离线界面开发，切勿在生产环境启用。

### 完整本地 GPU 部署

1. **安装 ComfyUI**（本仓库不内置）。在 `http://127.0.0.1:8188` 启动（可通过 `COMFYUI_URL` 修改）。把 `comfy-node/ComfyUI-StageDesk-Tools` 复制到你的 `ComfyUI/custom_nodes/`，按所选管线安装第三方节点包，然后重启 ComfyUI。详见 [模型接入指南](docs/MODEL-RECIPES.zh.md)。
2. **从官方或合法渠道下载权重**并放到 ComfyUI 可识别的位置。若文件名或量化版本与默认值不同，复制 `config/models.example.json` 为 `config/models.local.json`，只覆盖需要的字段（也可用 `STAGEDESK_MODEL_CONFIG` 指向自定义文件）。
3. **配置环境变量。** 必须设置 `AIGC_ALLOW_GENERATE=1` 才会真正派发任务。常用变量如下：

   | 变量 | 作用 | 默认值 |
   | --- | --- | --- |
   | `STAGEDESK_HOST` / `STAGEDESK_PORT` | 网关监听地址与端口 | `127.0.0.1` / `3308` |
   | `STAGEDESK_DATA_DIR` | 运行时数据目录（默认 `data/`） | `<仓库>/data` |
   | `COMFYUI_URL` | ComfyUI API 地址 | `http://127.0.0.1:8188` |
   | `COMFYUI_ROOT` | ComfyUI 安装根目录；用于 `lora:install` 与部分默认路径查找 | 空 |
   | `FFMPEG_PATH` | 媒体探测、合流、代理、导出使用的 FFmpeg | `PATH` 中的 `ffmpeg` |
   | `FFPROBE_PATH` | 视频探测使用的 ffprobe | `PATH` 中的 `ffprobe` |
   | `AIGC_ALLOW_GENERATE` | 必须为 `1` 才派发真实任务 | 关闭 |
   | `DIRECTOR_API_KEY` / `DEEPSEEK_API_KEY` | 导演可选的默认密钥（也可在界面保存） | 空 |
   | `QWEN_BASE_URL` / `QWEN_MODEL` | 本地 OpenAI 兼容 LLM 与导演的 `local-qwen` 档位 | `http://127.0.0.1:8316/v1` / `qwen3.6` |
   | `STAGEDESK_MODEL_CONFIG` | 另指定模型覆盖 JSON | `config/models.local.json` |
   | `STAGEDESK_LORA_CONFIG` | 另指定 LoRA 注册表 JSON | `config/loras.local.json` |

4. **启动生产单端口服务：**

   ```sh
   npm run build
   npm start
   ```

   打开 `http://127.0.0.1:3308`。网关在同一端口同时提供构建后的 `web/dist` 与 API。

> `npm start`、`npm run dev`、`npm run lora:*`、远程代理和两个 `.cmd` 启动器会自动读取项目根目录的 `.env`（如有）。Shell 已设置的值优先，包括空字符串。在 Shell 设置 `STAGEDESK_SKIP_DOTENV=1` 可关闭自动加载。仍兼容显式 `node --env-file=.env`。请勿把密钥放进可能发往浏览器的 `VITE_` 变量。
>
> `.env.example` 是列出这些变量的模板（包括 `AIGC_ALLOW_GENERATE`、`FFPROBE_PATH`、`DEEPSEEK_API_KEY`、`QWEN_BASE_URL` 与 `QWEN_MODEL`），所有密钥保持留空。`.env` 已被 Git 忽略，切勿提交真实密钥。

### 开发模式

`npm run dev` 会同时启动 `127.0.0.1:3308` 的网关与 `127.0.0.1:3310` 的 Vite 开发服务器。`npm run verify` 会依次执行类型检查、全部服务端与前端测试以及生产构建。

## 架构与仓库地图

| 路径 | 职责 |
| --- | --- |
| `web/` | React + Vite + Three.js 工作台：桌面与移动端界面、无限画布、时间线、3D 舞台、导演抽屉、PWA 清单与图标。 |
| `server/` | Node.js 网关：HTTP / WebSocket API、工作区与资产存储（SQLite）、模型目录与就绪检查、ComfyUI 图构建器、单 GPU 调度器、画布导演、stage3D CPU 渲染器、媒体链路。 |
| `comfy-node/ComfyUI-StageDesk-Tools/` | Wan 系列管线使用的自研 ComfyUI 节点（串行 CFG 守卫、阶段显存卸载、相机嵌入、首尾帧条件）。 |
| `config/` | `models.example.json` 与 `loras.example.json` 示例模板；你的 `*.local.json` 放在这里，已被 Git 忽略。 |
| `scripts/` | 跨平台开发启动器、Windows `.cmd` 启动脚本、远程访问代理及其测试。 |
| `docs/` | 双语用户与运维指南。 |
| `server/canvas-agent/skills/` | AI 导演加载的导演规则、流水线编排与风格技能。 |

## 真实边界说明（v0.1.0）

- **不内置任何模型或权重。** 每条模型路线都会实时对照 ComfyUI `/object_info` 评估；缺少节点或权重的管线会标为不可用并列出 `missing_weights`，其它已装路线与画布不受影响。
- **本地 TTS 脚本未内置。** `generate_speech` 会通过 `QWEN_TTS_PYTHON`（默认 `<COMFYUI_ROOT 或仓库>/QwenTTS.venv/Scripts/python.exe`）启动 `server/scripts/qwen_tts_worker.py`。该脚本及其 Python 环境不在本仓库中；缺少时 Qwen3-TTS 会显示不可用，配音任务会失败。
- **FFmpeg / ffprobe 为外部依赖。** 视频探测、封面、代理、时间线导出、硬切拼接、stage3D 控制视频编码以及台词 / 环境音合流都需要 `PATH` 中的 `ffmpeg` 或 `FFMPEG_PATH`（以及 `ffprobe` 或 `FFPROBE_PATH`）。缺少 FFmpeg 时相关测试会被跳过，对应媒体功能不可用。
- **LoRA 注入覆盖范围有限。** 用户安装的 LoRA 目前会注入 Krea 2 Turbo 与 Qwen Image 2.1 的文生图 / 改图计算图；为其它模型（如 FLUX 或 Wan）登记条目仅属元数据，不会改变 LoRA 能力，也不会造成管线误路由。精确兼容矩阵与当前单 LoRA 限制见 [自定义 LoRA 指南](docs/CUSTOM-LORA-GUIDE.zh.md)。
- **不宣称任何性能基准。** 速度与显存余量取决于你的显卡、驱动、ComfyUI 版本、注意力后端与量化方案。

## 致谢与许可

StageDesk 以 [MIT 协议](LICENSE) 开源，版权归 StageDesk Contributors（2026）。

`web/public/fonts/` 中内置的网页字体由以下开源字体本地子集化生成，均采用 **SIL Open Font License 1.1**：

- **Noto Sans SC** —— 界面正文（`@fontsource/noto-sans-sc` 5.3.0）
- **ZCOOL XiaoWei** —— 页面 / 标题展示（`@fontsource/zcool-xiaowei` 5.3.0）
- **Zhi Mang Xing** —— 品牌字标（`@fontsource/zhi-mang-xing` 5.3.0）

子集化脚本位于 `web/scripts/build-fonts.py` 与 `web/scripts/build-font-charset.mjs`。内置字体的来源与 SIL Open Font License 1.1 全文见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

感谢 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 以及开源模型与自定义节点社区。模型权重、LoRA 与第三方节点包不由本仓库分发，仍受各自许可约束。StageDesk 是独立项目。
