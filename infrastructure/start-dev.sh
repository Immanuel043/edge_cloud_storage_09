#!/bin/bash
# Start services in DEVELOPMENT mode
# Elasticsearch data persists in the elasticsearch_data volume
# (wipe it with: docker volume rm infrastructure_elasticsearch_data)

echo "🚀 Starting Edge Cloud Storage in DEVELOPMENT mode"
echo ""

docker-compose -f docker-compose.yml up -d

echo ""
echo "✅ Services started in development mode"
