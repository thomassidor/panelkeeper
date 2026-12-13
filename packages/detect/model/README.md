# Person detection model

`yolox_nano.onnx` is YOLOX-Nano, the ONNX export published with
[YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) by Megvii Inc., trained on COCO. It is used
unchanged, under the Apache License 2.0 (Copyright (c) 2021-2022 Megvii Inc.); see the repository's
[NOTICE](../../../NOTICE).

- Size: 3,659,407 bytes
- SHA-256: `c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d`

Only its "person" class is used (`src/detector.ts`). Why this model: `docs/03-controller.md`,
Decision 24.
