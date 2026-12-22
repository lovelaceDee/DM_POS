# The POS application. Built on the store machine by:  docker compose up -d --build
FROM node:22-slim
ENV NODE_ENV=production TZ=Asia/Manila
WORKDIR /app
COPY package.json package-lock.json ./
# tsx (a dev dependency) is what runs the TypeScript, so dev dependencies are installed on purpose.
RUN npm ci --include=dev && npm cache clean --force
COPY . .
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "deploy/entrypoint.sh"]
