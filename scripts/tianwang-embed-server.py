"""
Tianwang local embedding server (OpenAI-compatible /v1/embeddings).

Usage:
    python3 scripts/tianwang-embed-server.py

The Studio server reads SKOOB_EMBEDDING_BASE_URL / SKOOB_EMBEDDING_MODEL /
SKOOB_EMBEDDING_DIMENSIONS from .env. Default port is 8899.
"""
from flask import Flask, request, jsonify
from sentence_transformers import SentenceTransformer

app = Flask(__name__)
model = SentenceTransformer('BAAI/bge-small-zh-v1.5', local_files_only=True)


@app.post('/v1/embeddings')
def embeddings():
    data = request.get_json(force=True)
    inp = data.get('input')
    if isinstance(inp, str):
        inp = [inp]
    if not isinstance(inp, list) or len(inp) == 0:
        return jsonify(error='input must be a non-empty list'), 400
    vectors = model.encode(inp, normalize_embeddings=True)
    return jsonify({
        'object': 'list',
        'data': [
            {'object': 'embedding', 'index': i, 'embedding': [float(x) for x in v]}
            for i, v in enumerate(vectors)
        ],
        'model': 'bge-small-zh-v1.5',
        'usage': {'prompt_tokens': 0, 'total_tokens': 0},
    })


if __name__ == '__main__':
    # 0.0.0.0:容器内需经 eth0 被 docker 网络的其他服务(embed:8899)访问;本地 0.0.0.0 等价可用。
    app.run(host='0.0.0.0', port=8899, threaded=False)
