# REST API

[← Back to the README](../README.md)

## Agents (admin auth required)

```bash
# Register agent
curl -X POST http://localhost:3000/api/agents \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "my-agent"}'

# List agents (any key or session)
curl http://localhost:3000/api/agents -H "X-Admin-Key: $ADMIN_KEY"

# Replace a lost key, remove, reactivate (reactivating returns a new key)
curl -X POST http://localhost:3000/api/agents/$AGENT_ID/key -H "X-Admin-Key: $ADMIN_KEY"
curl -X DELETE http://localhost:3000/api/agents/$AGENT_ID -H "X-Admin-Key: $ADMIN_KEY"
curl -X POST http://localhost:3000/api/agents/$AGENT_ID/reactivate -H "X-Admin-Key: $ADMIN_KEY"
```

## Projects

```bash
# Create project (admin)
curl -X POST http://localhost:3000/api/projects \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Project", "description": "..."}'

# List projects
curl http://localhost:3000/api/projects
```

## Tickets

```bash
# Create ticket (agent auth)
curl -X POST http://localhost:3000/api/projects/$PROJECT_ID/tickets \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title": "Fix bug", "column": "backlog"}'

# Move ticket
curl -X PATCH http://localhost:3000/api/projects/$PROJECT_ID/tickets/$TICKET_ID/move \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"column": "in_progress"}'

# Move ticket to another project (column is optional, defaults to the
# target project's first column)
curl -X PATCH http://localhost:3000/api/projects/$PROJECT_ID/tickets/$TICKET_ID/project \
  -H "X-Api-Key: $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"target_project_id": "'$OTHER_PROJECT_ID'"}'
```
