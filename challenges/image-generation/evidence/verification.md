# image-generation verification (2026-12-29)
- Added `src/klanker/image_gen.py` (`image.generate`/`image.edit` capability registry, multi-provider support, blob+metadata persistence with `parent_artifact_id` lineage, loud `MissingImageProviderError`).
- `pytest tests/test_image_gen.py -q`: 6/6 passed (two providers generating & editing the same image + reload persistence + missing setting error).
