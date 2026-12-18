"""Read existing media metadata only; never save or rewrite source media."""
import sys, json, warnings
from pathlib import Path
from PIL import Image
warnings.simplefilter('error', Image.DecompressionBombWarning)

def inspect(filename):
    result = {}
    try:
        if Path(filename).suffix.lower() in {'.mp4', '.mov', '.webm', '.mkv', '.avi'}:
            import cv2
            cap = cv2.VideoCapture(filename)
            try:
                if not cap.isOpened(): raise ValueError('video metadata unavailable')
                w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
                fps, frames = cap.get(cv2.CAP_PROP_FPS), cap.get(cv2.CAP_PROP_FRAME_COUNT)
                result.update(width=w or None, height=h or None,
                              duration=frames / fps if fps > 0 and frames > 0 else None,
                              duration_source='opencv_frame_count_fps')
            finally: cap.release()
        else:
            with Image.open(filename) as image:
                result.update(width=image.width, height=image.height)
                raw = image.info.get('prompt')
                if isinstance(raw, str) and len(raw) < 2000000:
                    graph = json.loads(raw)
                    texts, classes = [], []
                    for node in graph.values():
                        if not isinstance(node, dict): continue
                        classes.append(str(node.get('class_type', '')))
                        for key, value in node.get('inputs', {}).items():
                            if key in ('text', 'prompt', 'positive_prompt') and isinstance(value, str): texts.append(value[:4000])
                    result.update(prompt=' '.join(dict.fromkeys(texts))[:12000],
                                  workflow=' '.join(sorted(set(classes))),
                                  workflow_source='png_prompt_metadata')
    except Exception as error:
        result['metadata_error'] = type(error).__name__ + ': ' + str(error)[:250]
    return result

for line in sys.stdin:
    try:
        name = json.loads(line)
        print(json.dumps(inspect(name), ensure_ascii=False), flush=True)
    except Exception as error:
        print(json.dumps({'metadata_error': str(error)[:250]}), flush=True)
