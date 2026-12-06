FROM node:20-alpine
WORKDIR /app
COPY package.json server.js catalog-utils.js smart-sorter.js taxonomy.json supabase-store.js ai-provider.js auth.js request-context.js auth.html auth.css auth-ui.js landing.html landing.css landing.js index.html styles.css app.js privacy.html terms.html ./
ENV HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787
CMD ["node", "server.js"]
