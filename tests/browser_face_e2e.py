"""Previous face-AI browser-test entry point.

The InsightFace/ArcFace stubs from the earlier implementation were retired. Keep this
entry point for local workflows, but run the real pinned YuNet/SFace + MediaPipe
Chromium smoke test instead. This checks actual local runtime/model loading, not
recognition accuracy or the production Cloudflare deployment.
"""
from browser_sface_runtime import main

if __name__ == "__main__":
    main()
