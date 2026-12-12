FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app

COPY app.py ./
COPY static/ ./static/

EXPOSE 8000
CMD ["python", "app.py"]
