# Build locally from the same CPU-only runtime already deployed for embedding.
# Context: reference-scorer.py plus a reviewed model-cache/hub snapshot.
FROM skoob-embed:20260913
USER root
RUN pip install --no-cache-dir accelerate==1.10.1
ENV HF_HOME=/model-cache HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
    OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 TOKENIZERS_PARALLELISM=false \
    MALLOC_ARENA_MAX=2 PYTHONUNBUFFERED=1
COPY model-cache /model-cache
RUN echo 1 > /model-cache/hub/version.txt
COPY reference-scorer.py /app/reference-scorer.py
USER 65532:65532
EXPOSE 8129
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8129/health',timeout=3).read()"
CMD ["python", "/app/reference-scorer.py", "--model", "Qwen/Qwen2.5-0.5B", "--revision", "060db6499f32faf8b98477b0a26969ef7d8b9987", "--host", "0.0.0.0", "--port", "8129", "--device", "cpu", "--context-window", "256", "--stride", "192"]
