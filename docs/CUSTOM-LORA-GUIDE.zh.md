# 自定义 LoRA 指南

[English](CUSTOM-LORA-GUIDE.md) · [返回首页](../README.zh.md) · [8GB 显存实战指南](8GB-VRAM-PLAYBOOK.zh.md) · [模型接入指南](MODEL-RECIPES.zh.md)

## 1. 设计哲学：风格完全归你

StageDesk 内置的 LoRA 注册表**刻意保持为空**（`server/krea-registry.mjs` 中的 `KREA_LORA_REGISTRY = []`）。仓库不内置任何第三方或成人权重，也不默认启用隐藏风格。工作台只展示你本地注册表里真实存在的条目：

- 注册表文件：默认 `config/loras.local.json`，可用 `STAGEDESK_LORA_CONFIG` 或 `--config <file>` 改路径。
- 权重目录：读取 `<COMFYUI_ROOT>/models/loras`（未设置 `COMFYUI_ROOT` 时为 `<仓库>/ComfyUI/models/loras`）。
- 每个条目都是完全属于你的元数据：显示名、分类、兼容模型 ID、强度范围、SHA-256 指纹、许可备注与触发词。

也就是说，风格、角色、光影与画质的 100% 扩展权交还给你。请自行从合法渠道下载权重，并在使用或再分发前确认每个 LoRA 的许可条款。

## 2. 一键命令行接入（推荐）

工具位于 `server/tools/lora-helper.mjs`，已封装为以下 npm 脚本：

```sh
npm run lora:inspect -- <file.safetensors> [options]
npm run lora:install -- <file.safetensors> [options]
npm run lora:list
npm run lora:verify
node server/tools/lora-helper.mjs remove <id>
```

> [!NOTE]
> npm 传参必须在脚本名后加 `--`。`npm run lora:*` 不会自动加载 `.env`；请在 shell 中导出 `COMFYUI_ROOT`、`COMFYUI_URL`、`STAGEDESK_LORA_CONFIG` 与 `STAGEDESK_URL`，或改用 `--comfy-root` / `--config` 参数，或直接用 `node --env-file=.env server/tools/lora-helper.mjs ...` 调用。

### 2.1 检查权重文件（不写入任何内容）

```sh
npm run lora:inspect -- ./downloads/ink_wash_v1.safetensors --base qwen21
```

`inspect` 会校验 `.safetensors` 文件头、计算字节数与 SHA-256，并打印将要写入的注册表条目，不复制也不修改任何文件。不传 `--base` 或 `--models` 时仍会校验文件并给出提示。

### 2.2 安装并注册

```sh
npm run lora:install -- ./downloads/ink_wash_v1.safetensors \
  --base qwen21 \
  --id ink_wash_style \
  --name "Ink Wash Style" \
  --category "风格" \
  --trigger "ink wash, monochrome" \
  --default 0.8 --min 0.4 --max 1.2 --step 0.05
```

执行过程：

1. 校验 safetensors 文件头并计算 SHA-256。
2. 在触碰磁盘前完成整个条目的结构校验。
3. 拒绝重复的 `id` 或 `comfy_name`。
4. 若设置了 `COMFYUI_ROOT` 或 `--comfy-root`，把权重复制到 `<root>/models/loras/<comfy_name>`（需要时自动创建 `krea2/` 等子目录），且不会覆盖不同路径上的同名目标文件。未设置 `COMFYUI_ROOT` 时**不复制**文件，只登记相对路径，需要你自行把文件放到 ComfyUI 的 `models/loras` 下。
5. 通过临时文件 + 重命名原子写入注册表，并立即回读解析自检。

加上 `--dry-run` 可只预览条目、配置路径与复制动作，不改动任何文件。

### 2.3 查看、校验与移除

```sh
npm run lora:list       # 注册条目、基座模型、兼容性与文件可用状态
npm run lora:verify     # 本地文件 + 字节数 + SHA-256；ComfyUI 与网关探测
node server/tools/lora-helper.mjs remove ink_wash_style
```

- `lora:list` 打印每个条目的强度范围、解析后的文件路径与 `available` 状态。可用要求文件存在、大小一致，且记录了 SHA-256 时指纹一致。
- `lora:verify` 执行三项检查：
  1. 本地文件存在性、字节数与 SHA-256。
  2. 通过 `GET <COMFYUI_URL>/object_info/LoraLoaderModelOnly` 检查 ComfyUI 是否识别 `comfy_name`（同时匹配反斜杠变体）。ComfyUI 不可达时显示 `[SKIP]`。
  3. 调用网关 `GET <STAGEDESK_URL>/api/krea/loras`（默认 `http://127.0.0.1:3308`）。网关不可达时显示 `[SKIP]`。
  任何本地或可达的检查失败都会以退出码 1 结束。
- `remove <id>` 只会从 JSON 配置中注销条目，**保留权重文件**；支持 `--dry-run` 预览。
- 网关需要时会重新从磁盘读取注册表，刷新工作台页面即可看到新列表；只有修改了 `config/models.local.json` 等启动期配置才需要重启网关。复制新权重后请重启或刷新 ComfyUI 以识别文件。

### 2.4 完整 CLI 参数表

命令：`list`、`verify`、`inspect <file.safetensors>`、`install <file.safetensors>`、`remove <id>`、`help`（或 `--help`）。

| 参数 | 含义 |
| --- | --- |
| `--config <file>` | 本地 LoRA 注册表 JSON（默认 `config/loras.local.json`，或环境变量 `STAGEDESK_LORA_CONFIG`）。 |
| `--base <name>` | 基座档位：`krea2`、`qwen21`、`flux`、`wan22`、`custom`。 |
| `--models <id1,id2>` | 显式指定兼容模型 ID，覆盖 `--base` 的默认列表；`--base custom` 时必填。 |
| `--base-model "<label>"` | `custom` 基座的显示名称（帮助文本未列出，但参数解析器确实支持）。 |
| `--id <id>` | 唯一小写 ID（2–64 位 `a-z`、`0-9`、`_`、`-`）；默认由文件名生成。 |
| `--name "<name>"` | UI 显示名称；默认等于 ID。 |
| `--category "<label>"` | UI 分类；默认 `自定义`。 |
| `--trigger "<text>"` | 随条目保存的触发词元数据（不会自动注入提示词，见 §5）。 |
| `--comfy-name <relpath>` | `ComfyUI/models/loras` 下的相对路径（正反斜杠会归一化；拒绝绝对路径与 `..`）。 |
| `--comfy-root <dir>` | ComfyUI 安装根目录，覆盖 `COMFYUI_ROOT`，设置后启用复制。 |
| `--creator "<name>"` | 可选作者标签；默认 `local`。 |
| `--source "<url>"` | 可选来源 URL，同时写入 `source` 与 `download_source`。 |
| `--version "<ver>"` | 可选版本标签；默认 `1.0`。 |
| `--default <n>` | 默认强度；档位默认 `0.8`。 |
| `--min <n>` / `--max <n>` | 最小 / 最大强度；档位默认 `0.4` / `1.2`，必须满足 `min <= default <= max`。 |
| `--step <n>` | 滑块步长；默认 `0.05`，必须大于 0。 |
| `--dry-run` | 仅预览，不复制也不写配置（`install` 与 `remove` 均支持）。 |

环境变量：`COMFYUI_ROOT`（权重目录根）、`COMFYUI_URL`（默认 `http://127.0.0.1:8188`）、`STAGEDESK_LORA_CONFIG`（注册表路径）、`STAGEDESK_URL`（默认 `http://127.0.0.1:3308`，供 `verify` 使用）。

### 2.5 基座档位

| `--base` | `base_model` 标签 | 默认 `compatible_models` | 默认 `comfy_name` 子目录 | 默认强度 |
| --- | --- | --- | --- | --- |
| `krea2` | Krea 2 | `krea2_turbo` | `krea2/` | 0.4 / 0.8 / 1.2 |
| `qwen21` | Qwen Image 2.1 | `qwen21_stock_t2i`、`qwen21_stock_edit` | 无 | 0.4 / 0.8 / 1.2 |
| `flux` | FLUX.2 Klein 4B | `flux_klein_4b` | 无 | 0.4 / 0.8 / 1.2 |
| `wan22` | Wan 2.2 | `wan22_cinema_i2v`、`wan22_i2v_lightning`、`wan22_fun_control`、`wan22_fun_camera`、`wan22_s2v` | 无 | 0.4 / 0.8 / 1.2 |
| `custom` | Custom | 无（必须提供 `--models`） | 无 | 0.4 / 0.8 / 1.2 |

## 3. 安全校验机制

`server/tools/lora-helper.mjs` 在写入前完成以下检查：

- **真实 `.safetensors` 文件头校验。** 文件至少 64 字节；读取前 8 字节小端序头长度，要求大于 2、不超过 64 MiB 且小于文件长度；随后把该段解析为 UTF-8 JSON，要求是对象且除 `__metadata__` 外至少包含一个张量键。被保存成 `.safetensors` 的 HTML 404 / 登录页会在这里被明确拒绝，而不会复制进 ComfyUI。
- **SHA-256 指纹。** 对整个文件计算大写十六进制哈希，与 `bytes` 一起写入条目。`verify`、`list` 以及网关入队前检查都会把真实文件与这些值比对。
- **入队前运行时复验。** `server/krea-registry.mjs` 的 `resolveKreaLoraSelections()` 会在任务进入队列前重新验证文件存在性、大小与 SHA-256。文件缺失或被替换会抛出 `LORA_FILE_UNAVAILABLE`（若请求快照引用旧指纹则为 `HISTORICAL_LORA_UNAVAILABLE`）；强度越界抛出 `LORA_STRENGTH_OUT_OF_RANGE`；模型不兼容抛出 `LORA_MODEL_UNSUPPORTED`。
- **绝不修改源码。** 工具只写入本地注册表 JSON（默认 `config/loras.local.json`，或 `--config` / `STAGEDESK_LORA_CONFIG`），采用临时文件 + 原子重命名；`server/krea-registry.mjs` 保持不变，测试会断言其内容与修改时间均未变化。
- **文件系统防护。** `filename` 必须是不含路径分隔符的纯 `.safetensors` 文件名；`comfy_name` 必须留在 `models/loras` 内（拒绝绝对路径、盘符、`.`、`..` 段）。复制时绝不覆盖不同路径上已存在的同名目标。

## 4. 手动编辑与注册表 Schema

注册表文件可以是 JSON 数组，也可以是 `{ "version": 1, "loras": [...] }`。`config/loras.example.json` 是含两个占位条目的完整示例。条目由 `validateLoraEntry()` 校验：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 2–64 位小写字母、数字、`_` 或 `-`；文件内唯一。 |
| `display_name`（或 `name`） | 是 | 非空显示名。 |
| `filename` | 是 | 纯 `.safetensors` 文件名，不含斜杠。 |
| `compatible_models` | 是 | 非空模型 ID 数组，如 `qwen21_stock_t2i`；重复项会被去重。 |
| `comfy_name` | 否 | `models/loras` 下的相对路径，默认等于 `filename`；Krea 使用 `krea2/...` 子目录。 |
| `category` | 否 | 默认 `自定义`。 |
| `base_model` | 否 | 默认 `Custom`。 |
| `compatibility_status` | 否 | 以模型 ID 为键的对象；缺失项默认 `LOAD PASS / EFFECT NOT VERIFIED`。界面会隐藏对应状态为 `FAIL` 或 `NOT TESTED` 的条目。 |
| `creator`、`source`、`download_source`、`source_type` | 否 | 来源标签；默认 `local`、`local`、`local`、`LOCAL / INSTALLED`。 |
| `civitai_model_id` | 否 | 可选的站外参考 ID，会保留在规范化条目中。 |
| `version`、`version_id`、`released_at` | 否 | 版本元数据；默认 `1.0`、`1`、当前 ISO 时间。 |
| `bytes` | 否 | 与权重文件大小一致的非负整数。 |
| `sha256` | 否 | 64 位十六进制字符串，保存时转为大写；强烈建议填写。 |
| `license` | 否 | 对象 `{ name, allow_no_credit, allow_commercial_use, allow_derivatives, allow_different_license }`，默认 `UNKNOWN`。工具只记录你的声明，不核验许可。 |
| `default_strength`、`min_strength`、`max_strength` | 否 | 默认 `0.8`、`0.4`、`1.2`；必须满足 `min <= default <= max`。 |
| `strength_step` | 否 | 默认 `0.05`，必须大于 0。 |
| `strength_source` | 否 | 元数据中的自由文本备注。 |
| `trigger` | 否 | 触发词元数据；空字符串或纯空白会变成 `null`。 |
| `clip_skip` | 否 | 若提供会校验为非负数，但当前代码不会把它写入规范化条目，计算图也未使用它。 |

未知键（包括 `_comment`）会被校验器忽略。手工最小条目示例：

```json
{
  "version": 1,
  "loras": [
    {
      "id": "ink_wash_style",
      "display_name": "Ink Wash Style",
      "category": "风格",
      "filename": "ink_wash_v1.safetensors",
      "comfy_name": "ink_wash_v1.safetensors",
      "base_model": "Qwen Image 2.1",
      "compatible_models": ["qwen21_stock_t2i", "qwen21_stock_edit"],
      "bytes": 12345678,
      "sha256": "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF",
      "default_strength": 0.8,
      "min_strength": 0.4,
      "max_strength": 1.2,
      "strength_step": 0.05,
      "trigger": "ink wash"
    }
  ]
}
```

省略 `bytes` 或 `sha256` 仍可加载，但会失去损坏检测与运行时指纹复验。

## 5. 兼容矩阵、叠加与强度调优

### 5.1 实际注入范围

目录就绪检查与界面会为接受用户 LoRA 的计算图标出 LoRA 能力。当前真实行为如下：

| 基座 / 模型 ID | 注册表是否接受 | 是否注入生成图 | 说明 |
| --- | --- | --- | --- |
| Qwen Image 2.1 — `qwen21_stock_t2i`、`qwen21_stock_edit` | 是（`--base qwen21`） | **是** | `buildQwen21T2IGraph` 与 `buildQwen21EditGraph` 会把校验后的选择追加为 `LoraLoaderModelOnly` 节点。 |
| Krea 2 Turbo — `krea2_turbo` | 是（`--base krea2`） | **是** | `buildKrea2T2IGraph` 在 UNet 上追加 `LoraLoaderModelOnly`。 |
| FLUX.2 Klein 4B — `flux_klein_4b` | 是（`--base flux`） | **否** | `buildKleinEditGraph` 与 `buildKleinMaskEditGraph` 没有用户 LoRA 加载器，前端也不为该模型显示 LoRA 控件。即使登记了 FLUX 条目，`modelSupportsLora('flux_klein_4b')` 仍为 `false`，改图请求始终停留在 Klein 管线，绝不会误路由到 Qwen 2.1；向 FLUX 传入 LoRA 选择会以 `LORA_MODEL_UNSUPPORTED` 拒绝。 |
| Wan 2.2 — `wan22_cinema_i2v`、`wan22_i2v_lightning`、`wan22_fun_control`、`wan22_fun_camera`、`wan22_s2v` | 是（`--base wan22`） | **否** | Wan 图加载的是 `config/models.local.json` 中固定的 `lora_high` / `lora_low` / `lora_fast` 文件名；视频请求不读取用户 LoRA 选择。登记 Wan 条目仅为元数据，`modelSupportsLora()` 仍为 `false`。 |
| `--base custom` + `--models <ids>` | 是 | 仅当 ID 属于上面已接线的图片模型 | 自造模型 ID 不在前端目录中，无法选择；`compatible_models` 必须引用真实目录 ID。 |

后端 `modelSupportsLora()` 只对三个已接入 LoRA 节点的模型 ID（`krea2_turbo`、`qwen21_stock_t2i`、`qwen21_stock_edit`）返回 `true`。登记 FLUX 或 Wan 条目仅属元数据：既不能把模型变成 LoRA 可用，也不会让 FLUX 改图误路由到 Qwen 2.1。前端只在 `capabilities.lora` 为真的模型上显示 LoRA 控件（Krea 2 Turbo、Qwen Image 2.1 文生图与改图）；导演计划 Schema 也把 `loras` 限制为最多 1 项。为 FLUX 或 Wan 注册元数据条目仍可用于编目和 `lora:verify`，但在 v0.1 中不会注入 FLUX 或 Wan 的生成流程。

### 5.2 多 LoRA 叠加：当前限制与替代方案

当前版本后端**拒绝单次请求选择多个 LoRA**：

- `normalizeKreaLoraSelections()` 在选择数组多于一项时抛出 `LORA_STACK_NOT_SUPPORTED`。
- 画布导演 Schema 中 `loras` 为 `maxItems: 1`。
- 界面每个节点 / 输入框只提供一个 LoRA 选择器和一个强度滑块。

图构建辅助函数 `appendLoraChain()` 能够渲染多个串联的 `LoraLoaderModelOnly` 节点，说明图构建层已为多适配器预留能力，但请求校验目前把列表限制为 1。当前可用的组合思路：

1. **只选最合适的一个 LoRA**，其余风格通过提示词、画风包和参考图表达。
2. **离线合并权重**为一个 `.safetensors` 文件（使用你信任的合并工具），再以新的 ID 与 SHA-256 注册合并文件。合并前确认源 LoRA 许可允许衍生与再分发。
3. **分两遍生成：** 先用 LoRA A 做风格遍，再把结果作为源图用 LoRA B 发一次改图请求；每遍只用一个 LoRA，血缘链路会记录整个过程。

### 5.3 强度与触发词建议

- 从条目默认强度开始（档位默认 `0.8`）。全局风格类 LoRA 常用 `0.5–0.7` 以更好保留底模人体结构；角色 / 脸部类常用 `0.7–0.9` 起步。只能在注册的 `min_strength`–`max_strength` 范围内调整，越界会被后端以 `LORA_STRENGTH_OUT_OF_RANGE` 拒绝。
- 滑块使用条目中的 `min_strength`、`max_strength` 与 `strength_step`。建议把范围收紧，避免误调值浪费一次生成。
- `trigger` 只作为元数据保存与展示，当前图构建器**不会自动把它拼接到提示词前面**；需要触发词时请自行写进提示词。
- 界面会在控件旁显示 `compatibility_status[modelId]`。状态为 `FAIL` 或 `NOT TESTED` 的条目会被排除出兼容选择器；未填写状态默认为 `LOAD PASS / EFFECT NOT VERIFIED`，表示文件能加载，但视觉效果仍需你自行确认。

## 6. 排错指南

| 现象 | 可能原因与处理 |
| --- | --- |
| `非法 safetensors 文件头` / 文件头错误 | 文件损坏或实际上是 HTML 错误页。请重新下载真实的 `.safetensors` 文件。 |
| `配置中已存在相同 id` / `相同 comfy_name` | 换一个 `--id` 或 `--comfy-name`，或先移除旧条目 / 重命名文件。 |
| `目标位置已存在同名文件` | 目标路径已有同名文件。确认后手动移走 / 删除，或换 `--comfy-name`。 |
| `COMFYUI_ROOT is not set; registered relative path ... without copying` | 注册成功但没有复制文件。请把文件放到 `<ComfyUI>/models/loras/<comfy_name>`，或设置 `COMFYUI_ROOT` / 传 `--comfy-root` 后重新安装。 |
| `lora:verify` 显示 `[NOT FOUND IN COMFYUI]` | `comfy_name` 与 ComfyUI 的 `lora_name` 不一致（Krea 需要 `krea2/` 前缀，其它模型也要匹配实际子目录）。复制后刷新或重启 ComfyUI。 |
| `SHA256 MISMATCH` 或 `SIZE MISMATCH` | 文件被替换或截断。重新运行 `inspect` 并更新 `bytes` / `sha256`，或换新 ID 重新安装。 |
| 界面显示“尚未配置可用的自定义 LoRA” | 当前模型没有 `available: true` 且兼容的条目。运行 `npm run lora:list` 检查文件路径与 `compatible_models`，然后刷新页面。 |
| 请求报 `LORA_MODEL_UNSUPPORTED` | 所选模型 ID 不在条目的 `compatible_models` 中，或该模型本身不支持用户 LoRA（v0.1 中的 FLUX 与 Wan）。请改用 Qwen Image 2.1 或 Krea 2 基座使用 LoRA 生成。 |
| 请求报 `LORA_FILE_UNAVAILABLE` | 文件缺失或指纹与注册时不一致，或 `COMFYUI_ROOT` 指向了错误根目录。用 `lora:list` 检查。 |
| 注册 FLUX LoRA 后，FLUX 改图表现得像 Qwen | 当前版本不应出现：`modelSupportsLora('flux_klein_4b')` 恒为 `false`，FLUX 改图固定 `use_qwen21: false`（`klein_edit` / `klein_mask_edit`）。若出现 Qwen 风格输出，请检查请求是否真的发送了 `model_id: "flux_klein_4b"`，以及是否被自定义中转改写。 |
| FLUX 或 Wan 忽略了已注册的 LoRA | v0.1 的预期行为：只有 Krea 2 Turbo 与 Qwen Image 2.1 文生图 / 改图计算图会注入用户 LoRA，FLUX / Wan 条目仅为元数据。 |
