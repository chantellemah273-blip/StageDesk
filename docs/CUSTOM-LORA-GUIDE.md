# Custom LoRA Guide

[简体中文](CUSTOM-LORA-GUIDE.zh.md) · [Back to Home](../README.md) · [8GB Playbook](8GB-VRAM-PLAYBOOK.md) · [Model Recipes](MODEL-RECIPES.md)

## 1. Design philosophy: your styles stay yours

StageDesk ships an **intentionally empty** built-in LoRA registry (`KREA_LORA_REGISTRY = []` in `server/krea-registry.mjs`). No third-party or adult weights are bundled, and no hidden default style is enabled. The workbench only offers entries that exist in your local registry file:

- Registry file: `config/loras.local.json` by default. Override the path with `STAGEDESK_LORA_CONFIG` or `--config <file>`.
- Weight files: read from `<COMFYUI_ROOT>/models/loras` (or `<repo>/ComfyUI/models/loras` when `COMFYUI_ROOT` is not set).
- Every entry is user-owned metadata: display name, category, compatible model IDs, strength bounds, SHA-256 fingerprint, license notes and trigger text.

This means 100% of style, character, lighting and quality control belongs to you. You are responsible for downloading weights from lawful sources and checking each LoRA's license before use or redistribution.

## 2. One-command workflow (recommended)

The helper lives at `server/tools/lora-helper.mjs` and is exposed through npm scripts:

```sh
npm run lora:inspect -- <file.safetensors> [options]
npm run lora:install -- <file.safetensors> [options]
npm run lora:list
npm run lora:verify
node server/tools/lora-helper.mjs remove <id>
```

> [!NOTE]
> Pass script arguments after `--`. `npm start`, `npm run dev`, `npm run lora:*`, the remote proxy and both `.cmd` launchers automatically read the root `.env` if present. Shell values win, even empty strings. Set `STAGEDESK_SKIP_DOTENV=1` in the shell to skip automatic loading. Explicit `node --env-file=.env` still works. You can also pass `--comfy-root` and `--config`.

### 2.1 Inspect a weight file (no changes)

```sh
npm run lora:inspect -- ./downloads/ink_wash_v1.safetensors --base qwen21
```

`inspect` validates the `.safetensors` header, computes byte size and SHA-256, and prints the registry entry that would be written. It never copies or writes anything. Without `--base` or `--models` it still validates the file and prints a hint.

### 2.2 Install and register

```sh
npm run lora:install -- ./downloads/ink_wash_v1.safetensors \
  --base qwen21 \
  --id ink_wash_style \
  --name "Ink Wash Style" \
  --category "风格" \
  --trigger "ink wash, monochrome" \
  --default 0.8 --min 0.4 --max 1.2 --step 0.05
```

What happens:

1. The safetensors header is validated and a SHA-256 is computed.
2. The entry is fully validated before anything touches disk.
3. Duplicate `id` or `comfy_name` values are rejected.
4. If `COMFYUI_ROOT` or `--comfy-root` is set, the weight is copied to `<root>/models/loras/<comfy_name>` (creating subdirectories such as `krea2/` when needed) and an existing target at a different path is never overwritten. If `COMFYUI_ROOT` is not set, the file is **not** copied; the entry is registered with a relative path and you must place the file under your ComfyUI `models/loras` folder yourself.
5. The registry is written atomically (temporary file + rename) and parsed back as a self-check.

Add `--dry-run` to preview the entry, config path and copy operation without changing files.

### 2.3 List, verify and remove

```sh
npm run lora:list       # registry entries, base model, compatibility and file availability
npm run lora:verify     # local file + byte size + SHA-256; ComfyUI + gateway probes
node server/tools/lora-helper.mjs remove ink_wash_style
```

- `lora:list` prints each entry's strength range, resolved file path and `available` state. Availability requires the file to exist, match the recorded byte size and match the SHA-256 when recorded.
- `lora:verify` runs three checks:
  1. Local file existence, byte size and SHA-256.
  2. ComfyUI recognition via `GET <COMFYUI_URL>/object_info/LoraLoaderModelOnly`, comparing `comfy_name` against ComfyUI's `lora_name` list (backslash variants included). If ComfyUI is unreachable, this check is `[SKIP]`.
  3. Gateway API `GET <STAGEDESK_URL>/api/krea/loras` (default `http://127.0.0.1:3308`). If the gateway is unreachable, this check is `[SKIP]`.
  The command exits with code 1 if any local or reachable check fails.
- `remove <id>` unregisters the entry from the JSON config and **keeps the weight file**. `--dry-run` previews the removal.
- The registry file is read from disk when needed by the gateway, so a page reload refreshes the list; restart the gateway only if you changed `config/models.local.json` or other startup config. Restart or refresh ComfyUI after copying new weight files so ComfyUI sees them.

### 2.4 Complete CLI reference

Commands: `list`, `verify`, `inspect <file.safetensors>`, `install <file.safetensors>`, `remove <id>`, `help` (or `--help`).

| Option | Meaning |
| --- | --- |
| `--config <file>` | Local LoRA registry JSON (default `config/loras.local.json`, or `STAGEDESK_LORA_CONFIG`). |
| `--base <name>` | Base profile: `krea2`, `qwen21`, `flux`, `wan22` or `custom`. |
| `--models <id1,id2>` | Explicit compatible model IDs; overrides the `--base` list. Required with `--base custom`. |
| `--base-model "<label>"` | Optional display label for the base model when using `custom` (the usage text does not list it, but the parser accepts it). |
| `--id <id>` | Unique lowercase ID (2–64 chars: `a-z`, `0-9`, `_`, `-`). Defaults to a slug derived from the filename. |
| `--name "<name>"` | Display name shown in the UI. Defaults to the ID. |
| `--category "<label>"` | UI category. Default `自定义`. |
| `--trigger "<text>"` | Trigger words saved with the entry as metadata (not auto-injected into prompts; see §5). |
| `--comfy-name <relpath>` | Relative path under `ComfyUI/models/loras` (forward or back slashes are normalized; absolute paths and `..` are rejected). |
| `--comfy-root <dir>` | ComfyUI install root; overrides `COMFYUI_ROOT`. Enables copying. |
| `--creator "<name>"` | Optional creator label. Default `local`. |
| `--source "<url>"` | Optional source URL saved as `source` and `download_source`. |
| `--version "<ver>"` | Optional version label. Default `1.0`. |
| `--default <n>` | Default strength. Profile default `0.8`. |
| `--min <n>` / `--max <n>` | Minimum / maximum strength. Profile defaults `0.4` / `1.2`. Must satisfy `min <= default <= max`. |
| `--step <n>` | Slider step. Default `0.05`, must be `> 0`. |
| `--dry-run` | Preview only; copy nothing and write no config (supported by `install` and `remove`). |

Environment variables: `COMFYUI_ROOT` (weight directory root), `COMFYUI_URL` (default `http://127.0.0.1:8188`), `STAGEDESK_LORA_CONFIG` (registry path), `STAGEDESK_URL` (default `http://127.0.0.1:3308`, used by `verify`).

### 2.5 Base profiles

| `--base` | `base_model` label | Default `compatible_models` | Default `comfy_name` subfolder | Default strength |
| --- | --- | --- | --- | --- |
| `krea2` | Krea 2 | `krea2_turbo` | `krea2/` | 0.4 / 0.8 / 1.2 |
| `qwen21` | Qwen Image 2.1 | `qwen21_stock_t2i`, `qwen21_stock_edit` | none | 0.4 / 0.8 / 1.2 |
| `flux` | FLUX.2 Klein 4B | `flux_klein_4b` | none | 0.4 / 0.8 / 1.2 |
| `wan22` | Wan 2.2 | `wan22_cinema_i2v`, `wan22_i2v_lightning`, `wan22_fun_control`, `wan22_fun_camera`, `wan22_s2v` | none | 0.4 / 0.8 / 1.2 |
| `custom` | Custom | none (requires `--models`) | none | 0.4 / 0.8 / 1.2 |

## 3. Security and validation mechanics

`server/tools/lora-helper.mjs` validates before it writes:

- **Real `.safetensors` header check.** The file must be at least 64 bytes. The helper reads the 8-byte little-endian header length, requires it to be greater than 2, at most 64 MiB and smaller than the file, reads that header as UTF-8 JSON, and requires an object with at least one tensor key besides `__metadata__`. An HTML 404/login page saved with a `.safetensors` extension fails here with a clear error instead of being copied into ComfyUI.
- **SHA-256 fingerprint.** The full file is hashed (uppercase hex) and saved with `bytes` in the entry. `verify`, `list` and the gateway's pre-submit check all compare the real file against these values.
- **Runtime re-check before queueing.** `resolveKreaLoraSelections()` in `server/krea-registry.mjs` re-verifies file presence, byte size and SHA-256 before a job enters the queue. Missing or changed files fail with `LORA_FILE_UNAVAILABLE` (or `HISTORICAL_LORA_UNAVAILABLE` if a request snapshot references an older fingerprint). Out-of-range strength fails with `LORA_STRENGTH_OUT_OF_RANGE`; an incompatible model fails with `LORA_MODEL_UNSUPPORTED`.
- **Source code is never edited.** The helper only writes the local registry JSON (default `config/loras.local.json`, or `--config` / `STAGEDESK_LORA_CONFIG`), using a temporary file and atomic rename. `server/krea-registry.mjs` stays untouched; the test suite asserts its contents and mtime do not change.
- **Filesystem hygiene.** `filename` must be a plain `.safetensors` name with no path separators. `comfy_name` must stay inside `models/loras` (no absolute paths, drive letters, `.` or `..` segments). Copying never overwrites a different existing target file.

## 4. Manual editing and registry schema

The registry file may be either a JSON array or `{ "version": 1, "loras": [...] }`. `config/loras.example.json` is a complete example with two placeholder entries. Entries are validated by `validateLoraEntry()`:

| Field | Required | Notes |
| --- | --- | --- |
| `id` | yes | 2–64 lowercase letters, digits, `_` or `-`; unique in the file. |
| `display_name` (or `name`) | yes | Non-empty display name. |
| `filename` | yes | Plain `.safetensors` file name, no slashes. |
| `compatible_models` | yes | Non-empty array of model IDs such as `qwen21_stock_t2i`; duplicates are collapsed. |
| `comfy_name` | no | Relative path under `models/loras`; defaults to `filename`. Use `krea2/...` for the Krea subfolder. |
| `category` | no | Default `自定义`. |
| `base_model` | no | Default `Custom`. |
| `compatibility_status` | no | Object keyed by model ID; missing entries default to `LOAD PASS / EFFECT NOT VERIFIED`. The UI hides entries whose status for a model is `FAIL` or `NOT TESTED`. |
| `creator`, `source`, `download_source`, `source_type` | no | Provenance labels; defaults `local`, `local`, `local`, `LOCAL / INSTALLED`. |
| `civitai_model_id` | no | Optional external reference ID kept in the normalized entry. |
| `version`, `version_id`, `released_at` | no | Version metadata; defaults `1.0`, `1`, current ISO time. |
| `bytes` | no | Non-negative integer matching the weight file size. |
| `sha256` | no | 64-character hex string; stored uppercase. Strongly recommended. |
| `license` | no | Object `{ name, allow_no_credit, allow_commercial_use, allow_derivatives, allow_different_license }`. Defaults to `UNKNOWN`. The helper records your declaration; it does not verify the license. |
| `default_strength`, `min_strength`, `max_strength` | no | Defaults `0.8`, `0.4`, `1.2`; require `min <= default <= max`. |
| `strength_step` | no | Default `0.05`; must be `> 0`. |
| `strength_source` | no | Free-text note shown in metadata. |
| `trigger` | no | Trigger words stored as metadata; empty/whitespace becomes `null`. |
| `clip_skip` | no | Validated as a non-negative number if present, but current code does not persist it into the normalized entry or use it in graphs. |

Unknown keys (including `_comment`) are ignored by the validator. Minimal hand-written entry:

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

Omitting `bytes` or `sha256` makes the entry load, but you lose corruption detection and the runtime fingerprint check.

## 5. Compatibility matrix, stacking and strength tuning

### 5.1 What actually gets injected

The catalog-based readiness and UI mark LoRA capability for models whose graphs accept user LoRAs. The exact current behavior:

| Base / model ID | Registry accepts entry | Injected into generation graph? | Notes |
| --- | --- | --- | --- |
| Qwen Image 2.1 — `qwen21_stock_t2i`, `qwen21_stock_edit` | Yes (`--base qwen21`) | **Yes** | `buildQwen21T2IGraph` and `buildQwen21EditGraph` append `LoraLoaderModelOnly` nodes from the validated selection. |
| Krea 2 Turbo — `krea2_turbo` | Yes (`--base krea2`) | **Yes** | `buildKrea2T2IGraph` appends `LoraLoaderModelOnly` on the UNet. |
| FLUX.2 Klein 4B — `flux_klein_4b` | Yes (`--base flux`) | **No** | `buildKleinEditGraph` and `buildKleinMaskEditGraph` have no user-LoRA loader, and the frontend does not show LoRA controls for this model. `modelSupportsLora('flux_klein_4b')` stays `false` even when a FLUX entry is registered, so edit requests stay on the Klein pipeline and are never rerouted to Qwen 2.1; passing a LoRA selection to FLUX is rejected with `LORA_MODEL_UNSUPPORTED`. |
| Wan 2.2 — `wan22_cinema_i2v`, `wan22_i2v_lightning`, `wan22_fun_control`, `wan22_fun_camera`, `wan22_s2v` | Yes (`--base wan22`) | **No** | Wan graphs load fixed `lora_high` / `lora_low` / `lora_fast` filenames from `config/models.local.json`; video requests do not read user LoRA selections. Registering a Wan entry is metadata-only and leaves `modelSupportsLora()` false. |
| `--base custom` with `--models <ids>` | Yes | Only if the IDs are one of the wired image models above | A made-up model ID is not in the UI catalog and will not be selectable. `compatible_models` must reference real catalog IDs. |

The backend's `modelSupportsLora()` returns `true` only for the three wired model IDs (`krea2_turbo`, `qwen21_stock_t2i`, `qwen21_stock_edit`). Registering FLUX or Wan entries is metadata-only: it cannot flip a model to LoRA-capable and cannot reroute FLUX edits to Qwen 2.1. The frontend exposes LoRA controls only on models whose `capabilities.lora` is true (Krea 2 Turbo, Qwen Image 2.1 text-to-image and edit). The director's plan schema also caps `loras` to a single item. Registering metadata-only entries for FLUX or Wan is still useful for cataloging and `lora:verify`, but they are not injected into FLUX or Wan generation in v0.1.

### 5.2 Multi-LoRA stacking: current limit and workarounds

In this release, the backend **rejects more than one LoRA selection per request**:

- `normalizeKreaLoraSelections()` throws `LORA_STACK_NOT_SUPPORTED` when the selected array has more than one entry.
- The canvas director schema limits `loras` to `maxItems: 1`.
- The UI provides one LoRA selector and one strength slider per node/composer.

The graph helper `appendLoraChain()` can render a chain of `LoraLoaderModelOnly` nodes, so the graph builder is ready for multiple adapters, but request validation currently caps the list at one. Practical ways to combine styles today:

1. **Use a single best-fit LoRA** and express remaining style through prompts, style packs and reference images.
2. **Merge weights offline** into one `.safetensors` file with a tool you trust, then register the merged file as a new entry with its own SHA-256. Check both source licenses allow derivatives and redistribution.
3. **Two passes:** apply LoRA A for a style pass, then use the result as the source for a second edit request with LoRA B. Each pass uses one LoRA, and lineage records the chain.

### 5.3 Strength and trigger guidance

- Start at the entry's default (profile default `0.8`). For global style LoRAs, `0.5–0.7` often preserves base-model anatomy better; for character/face LoRAs, `0.7–0.9` is a common starting point. Raise or lower inside the registered `min_strength`–`max_strength` range; the backend rejects values outside it with `LORA_STRENGTH_OUT_OF_RANGE`.
- The slider uses `min_strength`, `max_strength` and `strength_step` from your registry entry. Keep the range tight so accidental values do not burn a generation.
- `trigger` is stored and shown as metadata, but current graph builders **do not automatically prepend it to your prompt**. Include the trigger words yourself in the prompt when the LoRA expects them.
- The UI displays `compatibility_status[modelId]` next to the control. Entries marked `FAIL` or `NOT TESTED` are filtered out of the compatible selector; omitted status defaults to `LOAD PASS / EFFECT NOT VERIFIED`, meaning the file loaded but visual effect still needs your own check.

## 6. Troubleshooting

| Symptom | Likely cause and fix |
| --- | --- |
| `非法 safetensors 文件头` / header error | The file is corrupted or is actually an HTML error page. Re-download the real `.safetensors` file. |
| `配置中已存在相同 id` / `相同 comfy_name` | Pick a new `--id` or `--comfy-name`, or remove the old entry/rename the file. |
| `目标位置已存在同名文件` | The destination already has a file with that name. Move/remove it deliberately or pass a different `--comfy-name`. |
| `COMFYUI_ROOT is not set; registered relative path ... without copying` | Registration succeeded, but the file was not copied. Place it at `<ComfyUI>/models/loras/<comfy_name>` or set `COMFYUI_ROOT` / pass `--comfy-root` and reinstall. |
| `lora:verify` prints `[NOT FOUND IN COMFYUI]` | `comfy_name` does not match ComfyUI's `lora_name` (for Krea use the `krea2/` prefix; for other models match the exact subfolder). Refresh/restart ComfyUI after copying. |
| `SHA256 MISMATCH` or `SIZE MISMATCH` | The file was replaced or truncated. Re-run `inspect` and update `bytes`/`sha256`, or reinstall under a new ID. |
| UI shows “尚未配置可用的自定义 LoRA” | No entry has `available: true` and compatibility for this model. Run `npm run lora:list`, check the file path and `compatible_models`, then reload the page. |
| Request fails `LORA_MODEL_UNSUPPORTED` | The selected model ID is not in the entry's `compatible_models`, or the model does not support user LoRAs (FLUX and Wan in v0.1). Use a Qwen Image 2.1 or Krea 2 base for LoRA generation. |
| Request fails `LORA_FILE_UNAVAILABLE` | File missing or fingerprint changed since registration, or `COMFYUI_ROOT` points to the wrong root. Check `lora:list`. |
| FLUX edit behaves like Qwen after registering a FLUX LoRA | Not expected in this release: `modelSupportsLora('flux_klein_4b')` is always `false` and FLUX edits are pinned to `use_qwen21: false` (`klein_edit` / `klein_mask_edit`). If you see Qwen-style output, check that the request actually sends `model_id: "flux_klein_4b"` and that the redirect is not from a custom relay. |
| FLUX or Wan ignores a registered LoRA | Expected in v0.1: only Krea 2 Turbo and Qwen Image 2.1 text-to-image/edit graphs inject user LoRAs. FLUX/Wan entries are metadata-only. |
