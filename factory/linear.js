// Minimal zero-dependency Linear GraphQL client for Zergr Factory.

const LINEAR_API = "https://api.linear.app/graphql";
export const BOT_TAG = "<!-- zergr-factory -->";

export class LinearClient {
  constructor(apiKey) {
    if (!apiKey) throw new Error("LINEAR_API_KEY is required");
    this.apiKey = apiKey;
  }

  async query(query, variables = {}) {
    const res = await fetch(LINEAR_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: this.apiKey,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      throw new Error(`Linear HTTP ${res.status}: ${await res.text()}`);
    }
    const json = await res.json();
    if (json.errors?.length) {
      throw new Error(`Linear GraphQL error: ${json.errors.map(e => e.message).join("; ")}`);
    }
    return json.data;
  }

  async getTeamStates(teamKey) {
    const data = await this.query(`
      query TeamStates($key: String!) {
        teams(filter: { key: { eq: $key } }) {
          nodes {
            id
            key
            name
            states { nodes { id name type } }
          }
        }
      }
    `, { key: teamKey });
    const team = data.teams?.nodes?.[0];
    if (!team) throw new Error(`Linear team "${teamKey}" not found`);
    const states = new Map();
    for (const s of team.states.nodes) {
      states.set(s.name.toLowerCase(), s);
    }
    return { team, states };
  }

  async listIssuesByState({ teamKey, stateName, label, maxPages = 4 }) {
    const filter = {
      team: { key: { eq: teamKey } },
      state: { name: { eqIgnoreCase: stateName } },
    };
    if (label) {
      filter.labels = { name: { eqIgnoreCase: label } };
    }
    const issues = [];
    let after = null;
    for (let page = 0; page < maxPages; page++) {
      const data = await this.query(`
        query Issues($filter: IssueFilter, $after: String) {
          issues(filter: $filter, first: 50, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              identifier
              title
              description
              priority
              url
              createdAt
              updatedAt
              creator { name email }
              assignee { name email }
              state { id name }
              labels { nodes { name } }
              comments(first: 30) {
                nodes {
                  id
                  body
                  createdAt
                  user { name email }
                }
              }
            }
          }
        }
      `, { filter, after });
      const conn = data.issues;
      issues.push(...(conn?.nodes ?? []));
      if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
      after = conn.pageInfo.endCursor;
    }
    // Highest priority first (1 = Urgent, 2 = High, 3 = Medium, 4 = Low, 0 = None)
    issues.sort((a, b) => {
      const pa = a.priority === 0 ? 99 : a.priority;
      const pb = b.priority === 0 ? 99 : b.priority;
      return pa - pb || a.createdAt.localeCompare(b.createdAt);
    });
    return issues;
  }

  async setIssueState(issueId, stateId) {
    await this.query(`
      mutation MoveIssue($id: String!, $stateId: String!) {
        issueUpdate(id: $id, input: { stateId: $stateId }) { success }
      }
    `, { id: issueId, stateId });
  }

  async addComment(issueId, body) {
    const tagged = `${body.trim()}\n\n${BOT_TAG}`;
    await this.query(`
      mutation AddComment($issueId: String!, $body: String!) {
        commentCreate(input: { issueId: $issueId, body: $body }) { success }
      }
    `, { issueId, body: tagged });
  }
}

export function isBotComment(comment) {
  return String(comment?.body ?? "").includes(BOT_TAG);
}
