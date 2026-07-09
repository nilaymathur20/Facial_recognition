import os
from pathlib import Path

from face_monitor.config import BACKEND_DIR, CONFIG, PROJECT_DIR


def normalize_face_filename(value: str) -> str:
    """Return a safe JPEG basename for a signature id or stored frame path."""
    filename = os.path.basename(str(value or "").strip())
    if not filename:
        return ""
    if not filename.lower().endswith(".jpg"):
        filename = f"{filename}.jpg"
    return filename


def face_directories() -> tuple[Path, ...]:
    """Primary runtime directory followed by supported legacy locations."""
    candidates = (
        Path(CONFIG.FACES_DIR),
        PROJECT_DIR / "data" / "faces",
        BACKEND_DIR / "data" / "faces",
    )
    unique = []
    seen = set()
    for candidate in candidates:
        resolved = candidate.expanduser().resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        unique.append(resolved)
    return tuple(unique)


def resolve_face_image(value: str) -> Path | None:
    """Find an existing face image across current and legacy storage roots."""
    filename = normalize_face_filename(value)
    if not filename:
        return None
    for directory in face_directories():
        candidate = directory / filename
        if candidate.is_file():
            return candidate
    return None


def delete_face_images(value: str) -> int:
    """Delete every copy of an image from known storage roots."""
    filename = normalize_face_filename(value)
    if not filename:
        return 0
    deleted = 0
    for directory in face_directories():
        candidate = directory / filename
        try:
            if candidate.is_file():
                candidate.unlink()
                deleted += 1
        except OSError as error:
            print(f"Could not delete face image {candidate}: {error}")
    return deleted


def save_face_image(value: str, image) -> bool:
    """Write a JPEG into the primary runtime directory and report failures."""
    filename = normalize_face_filename(value)
    if not filename or image is None or getattr(image, "size", 0) == 0:
        return False
    destination = Path(CONFIG.FACES_DIR).expanduser().resolve() / filename
    try:
        import cv2

        destination.parent.mkdir(parents=True, exist_ok=True)
        saved = bool(cv2.imwrite(str(destination), image))
        if not saved:
            print(f"OpenCV could not write face image {destination}")
        return saved
    except Exception as error:
        print(f"Could not save face image {destination}: {error}")
        return False
