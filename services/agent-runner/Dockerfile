# Execution image only. The authenticated runner control process runs on its own
# node; neither this image nor a user job receives a Docker socket or API keys.
FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && python3 -m venv /opt/runner-python \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --ignore-scripts --no-audit --no-fund tsx@4.22.1 typescript@5.9.3 \
    && npm install --prefix /opt/runner --ignore-scripts --no-audit --no-fund vscode-jsonrpc@8.2.1 typescript-language-server@4.3.4 typescript@5.9.3 \
    && npm cache clean --force
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential python3-dev \
    && rm -rf /var/lib/apt/lists/*
COPY workspace.mjs volume-helper.mjs capture-protocol.mjs log-collector.mjs execution-command.mjs dependencies.mjs install-dependencies.mjs resolve-npm.mjs resolve-npm-plan.mjs resolve-python.mjs resolve-python-locked.mjs resolve-python.py resolve-python-pip.py resolver-transport.mjs lsp-client.mjs lsp-command.mjs /opt/runner/
LABEL skoob.agent.volume-workspace="3"
LABEL skoob.agent.dependency-resolver="2"
LABEL skoob.agent.dependency-selection="2"
LABEL skoob.agent.native-build="1"
LABEL skoob.agent.python-source="1"
USER 1000:1000
WORKDIR /workspace
ENV HOME=/tmp/home PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/opt/python-dependencies
ENV npm_config_nodedir=/usr/local npm_config_python=/usr/bin/python3 npm_config_jobs=1
CMD ["/bin/sh"]
