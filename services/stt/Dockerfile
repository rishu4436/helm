# Optional self-hosted speech-to-text (faster-whisper). CPU only; ~1 GB RAM for the base.en model.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /stt
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY server.py .
ENV HELM_STT_HOST=0.0.0.0
EXPOSE 8178
CMD ["python", "server.py"]
