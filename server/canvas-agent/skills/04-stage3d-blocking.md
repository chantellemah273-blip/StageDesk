# 3D 白模预演与空间调度（按需启用，非默认必选项）

**克制启用红线**：单人镜头、常规表演、拔枪/拔刃、摘头盔、推眼镜、打响指、眼神特写与标准单向运镜，**一律不要建 `stage3d` 白模，也不要强上骨骼控制**！
- **默认优先 `wan22_cinema_i2v`（约 75% 镜头）**。用一张精绘动作起始态首帧，不传尾帧，原生 CFG 3.5 保留转身、迈步、挥袖、翻牌、拔刃、挑眉与情绪变化的自然惯性。
- **约 15% 需要克制运镜时才用 `wan22_fun_camera`**。`Zoom In/Out`、`Pan Up/Down/Left/Right` 优先单首帧 + `camera_preset` + `camera_speed: 0.6–1.2`。`orbit_left/right` 同样严禁速度超过 `1.2` 或配两张近乎同视角、同站姿的正面静帧。普通动作不用双帧。
- **仅在以下强空间场景才建 `stage3d`（`Sxx`）**：
  1. **多人同框且空间前后左右方位/遮挡关系容易混乱**（如双人错身走位、三人对峙、明确前景过肩遮挡）；
  2. **复杂过肩穿柱、大纵深精确机位穿越**；
  3. **需要明确骨骼走位控制（`wan22_fun_control`）或复刻外部参考动作视频**。

启用 `Sxx` 时：空间运镜选 `wan22_fun_camera`，骨骼走位/动作复刻选 `wan22_fun_control`（默认 OpenPose）。

**剪辑与声音**：紧凑动作可用 3.5 秒，完整动作收势可用 5 秒，表演、情绪、对白按约 5 秒规划。可见正脸或半侧脸开口必须用 `wan22_s2v`（精绘 `Ixx` + `audio_node_ref: "Axx"`，按台词定长）。需环境音时按《画面提示词与分镜工艺》串行 `wan22_s2v` → `mmaudio_v2a` → `video_audio_mux`（原 `Axx`，环境音压低 14 dB），禁止分叉；无口型视频仅在嘴不可见或画外台词时直接合流。全片只允许台词与真实物理场景音，禁止 BGM 和任何配乐。用景别递进、动作、视线承接做干净硬切，禁止在生图和视频提示词里写闪白、光波、烟雾、叠化或炫光等转场特效。

## 1. 舞台参数

- `scene`：`studio | empty_stage | street | dorm_room | classroom`。
- `actors[].pose`：`stand | walk | sit_chair | sit_floor | sit_bed | lie_bed | bend_over | raise_hand | lean_table`。
- `props[].kind`：`bed | bunk_bed | desk | chair | door | window | table | sofa | wall | pillar`。
- `camera.preset`：`push_in | pull_out | orbit_left | orbit_right | pan_left | pan_right | crane_up | static | custom`。
- `controlMode`：默认 `pose`（输出 COCO-18 OpenPose 彩色骨骼），明确需要深度引导时填 `depth`。两种模式都会 CPU 自动烘焙第 0 帧粘土白模构图预览图和控制视频。
- 用 `create_node(mode: "stage3d", stage3d_spec: {...})` 创建 `Sxx`，画幅与时长与镜头严格一致（推荐 5 秒）。

## 2. 运镜与物理安全红线（防止人物扭曲与漂移）

- 坐标系单位为米 `[x, y, z]`，`y` 向上，`rotationY: 0` 面向 `+z`。中近景推荐 `camera.from: [0, 1.45, 2.8–3.4]`、`lookAtFrom: [0, 1.35, 0]`，确保角色占画幅 ≥ 50%，避免过远导致小脸糊片。
- **相机位移克制**：5 秒单镜若包含人物走动、转身或挥刃，3D 相机总位移严格控制在 **≤ 2.5 米**、总绕行夹角 **≤ 90°**（例如只做平稳侧移或小弧度半环绕），**严禁一边让角色大幅冲刺跳跃、一边让相机横扫 5 米以上做 180° 甩镜**——剧烈视差加大幅人体动作会直接撕裂人物结构！
- **全程严禁穿模或倒挂**：起点、中段与终点都不可把角色放到相机身后，相机距最近角色 ≥ 1.2 米。
- 走位方向、`position → endPosition`、`rotationY → endRotationY` 必须与视频提示词里的左右方位和移动方向完全一致。

## 3. 三段出片链路（含场景资产零孤儿 + 首尾双帧铁律）

1. **建 3D 舞台 `Sxx`**：设定演员站位、视线、克制的相机起止点、画幅和时长。
2. **精绘首帧 `I_start`**（必须同时带入场景资产！）：
   - `ref_node_refs` 必须按 **`["Sxx", "I_char", "I_scene"]`** 绑定（若本幕新建了场景锚点 `I_scene`，严禁漏掉！多角色则继续追加角色立绘，最多 6 槽）。
   - 提示词明确分工：`@图1`（白模预览）仅提供空间构图、镜头机位与角色站位朝向；`@图2` 提供角色五官、发型、服饰与武器外观；`@图3` 提供真实建筑环境、色调与光影氛围。**严禁保留粘土白模质感**，同时首帧动作必须停留在**动作起始态**。
3. **精绘尾帧 `I_end`（关键！严禁引用 `Sxx`！）**：
   - `wan22_fun_camera` 默认单首帧。仅在主体位置、景别连续且需要锁脸落点（如背影转露脸）时精绘 `I_end`，严禁大跳景别或突变姿态。`wan22_fun_control` 可按骨骼走位约束选配尾帧。
   - **硬红线：`I_end` 严禁把 `Sxx` 放进 `ref_node_refs`！** 因为 `Sxx` 的静态预览图是**第 0 帧起始机位**，如果把 `Sxx` 喂给尾帧，首尾两帧就会被锁死在同一个视角，与 `Sxx` 相机轨迹正面对冲导致中段人物严重变形！
   - `I_end` 应直接引用 **`["I_char", "I_scene"]`**（或跨角色时 `[I_char1, I_char2, I_scene]`），并用文字精准描写与 **`Sxx.camera.to` 终点机位、终点景别及收势动作**完全吻合的画面（如需承接首帧局部光影也可参考首帧但必须显式声明「完全切换为终点机位视角」）。
4. **连出视频 `Vxx`**：
   - `wan22_fun_camera`：`ref_node_refs: ["I_start"]` 或双帧 `["I_start", "I_end"]`，`control_node_ref: "Sxx"`，继承舞台画幅、时长与相机轨迹。
   - `wan22_fun_control`：`ref_node_refs: ["I_start", "I_end"]`（需要强化单人特写五官时第 3 槽追加 `I_char` 进入 `ref_conv`），`control_node_ref: "Sxx"` 独立接 OpenPose 骨骼视频。
   - 保持同镜画幅一致，单段支持 3.5、5 或 7 秒。

两路标准档均为 3 步高噪原生 CFG 3.5 + 5 步低噪 LightX2V CFG 1.0。单张背影首帧无露脸尾帧时，限制相机终点与转角，整段维持背影或不露脸侧影。
