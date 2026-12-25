FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y \
    ffmpeg \
    python3 \
    python3-venv \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/media-tools \
    && /opt/media-tools/bin/pip install --no-cache-dir yt-dlp gallery-dl

ENV PATH="/opt/media-tools/bin:${PATH}"

WORKDIR /app

COPY package*.json ./

RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production

CMD ["npm", "start"]
