# SAA-361 measurement browser (headless Chromium from the Playwright image).
FROM mcr.microsoft.com/playwright:v1.56.1-noble
RUN mkdir -p /opt/pw && cd /opt/pw && npm init -y >/dev/null && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install playwright@1.56.1
