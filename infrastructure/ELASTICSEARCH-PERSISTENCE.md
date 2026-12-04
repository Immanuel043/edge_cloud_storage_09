# Elasticsearch Persistence Configuration

Elasticsearch index data is stored in the `elasticsearch_data` named volume,
mounted by the base `docker-compose.yml`. It persists across container
restarts and recreation (`docker compose up -d --build`) in every mode: dev
(`-f docker-compose.dev.yml`), prod, `./start-dev.sh` and `./start-prod.sh`.

`docker-compose.persistent.yml` used to be the only file that mounted this
volume. The RUNBOOK's prod commands never included it, so production lost its
search index whenever Elasticsearch was recreated. That overlay is now a no-op
kept so existing commands still work.

To start with an empty index (for example in dev), remove the volume while the
stack is down and re-index (see "Migrating Existing Files" below):

```bash
cd infrastructure
docker compose down
docker volume rm infrastructure_elasticsearch_data
```

Snapshots are separate: they go to the `elasticsearch_snapshots` volume via the
`es-snapshot-runner` sidecar (production profile).

## Managing Persistent Data

### View Volumes
```bash
docker volume ls
```

### Inspect Elasticsearch Volume
```bash
docker volume inspect infrastructure_elasticsearch_data
```

### Backup Elasticsearch Data
```bash
# Create backup
docker run --rm -v infrastructure_elasticsearch_data:/data -v $(pwd):/backup alpine tar czf /backup/elasticsearch-backup.tar.gz -C /data .

# Restore backup
docker run --rm -v infrastructure_elasticsearch_data:/data -v $(pwd):/backup alpine sh -c "cd /data && tar xzf /backup/elasticsearch-backup.tar.gz"
```

### Remove Elasticsearch Volume (Clear All Search Data)
```bash
# Stop services first
docker-compose down

# Remove volume
docker volume rm infrastructure_elasticsearch_data

# Restart services
./start-prod.sh
```

## Migrating Existing Files to Search Index

If you have existing files in the database that were uploaded before search was implemented, you need to index them:

```bash
# Run the migration script
docker exec edge-storage-service python -m app.scripts.index_existing_files
```

This will:
1. Connect to Elasticsearch
2. Index all existing files from database
3. Index all existing folders from database
4. Show progress and results

## Production Recommendations

For production deployments:

1. ✅ **Persistence is on by default** (`elasticsearch_data` volume)
2. ✅ **Regular backups** of the elasticsearch_data volume
3. ✅ **Monitor disk space** for the volume
4. ✅ **Run migration** to index existing files
5. ✅ **Set up monitoring** for Elasticsearch health

## Troubleshooting

### Search returns no results
- Check if Elasticsearch is running: `docker ps | grep elasticsearch`
- Check Elasticsearch health: `curl http://localhost:9200/_cluster/health`
- Verify indices exist: `curl http://localhost:9200/_cat/indices`
- Check if files are indexed: See "Migrating Existing Files" above

### Container restart loses all search data
- Check the volume is mounted: `docker inspect edge-elasticsearch --format '{{json .Mounts}}'`
  should list `infrastructure_elasticsearch_data` at `/usr/share/elasticsearch/data`
- If the stack was started from another directory, its project name (and so
  the volume name) differs: `docker volume ls | grep elasticsearch_data`

### Volume taking too much disk space
- Check volume size: `docker system df -v`
- Consider cleaning up old indices
- Implement index lifecycle management policies
