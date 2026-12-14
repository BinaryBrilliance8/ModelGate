FROM python:3.14-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY apps/rag-service/requirements.txt ./
RUN python -m pip install --no-cache-dir -r requirements.txt && python -m pip check \
    && useradd -m -u 10001 rag && mkdir /reports && chown rag:rag /reports
COPY apps/rag-service/*.py apps/rag-service/*.sql ./
COPY evals/ ./evals/
USER rag
EXPOSE 8000
CMD ["python","-m","uvicorn","service:app","--host","0.0.0.0","--port","8000","--no-access-log","--no-proxy-headers"]
