interface PutIfAbsent {
  op: "put-if-absent";
  value: string;
}

interface GetRecord {
  op: "get";
}

interface AddMember {
  known: string[];
  limit: number;
  member: string;
  op: "add-member";
}

interface RemoveMember {
  member: string;
  op: "remove-member";
}

type IdentityRequest = AddMember | GetRecord | PutIfAbsent | RemoveMember;

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isIdentityRequest(value: unknown): value is IdentityRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const body = value as {
    known?: unknown;
    limit?: unknown;
    member?: unknown;
    op?: unknown;
    value?: unknown;
  };
  if (body.op === "get") {
    return true;
  }
  if (body.op === "put-if-absent") {
    return typeof body.value === "string";
  }
  if (body.op === "remove-member") {
    return typeof body.member === "string";
  }
  return (
    body.op === "add-member" &&
    typeof body.member === "string" &&
    typeof body.limit === "number" &&
    isStringArray(body.known)
  );
}

function readMembers(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  return isStringArray(parsed) ? parsed : [];
}

export class IdentityDO implements DurableObject {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (!isIdentityRequest(payload)) {
      return new Response("Bad Request", { status: 400 });
    }

    switch (payload.op) {
      case "get": {
        const record = await this.state.storage.get<string>("record");
        return Response.json({ record: record ?? null });
      }
      case "put-if-absent": {
        let created = false;
        let record = payload.value;
        await this.state.storage.transaction(async (txn) => {
          const current = await txn.get<string>("record");
          if (current) {
            record = current;
            created = false;
            return;
          }
          await txn.put("record", payload.value);
          record = payload.value;
          created = true;
        });
        return Response.json({ created, record });
      }
      case "add-member": {
        let created = false;
        let full = false;
        let count = 0;
        await this.state.storage.transaction(async (txn) => {
          const members = new Set(
            readMembers(await txn.get<string>("members"))
          );
          for (const feedId of payload.known) {
            members.add(feedId);
          }
          if (members.has(payload.member)) {
            created = false;
            full = false;
          } else if (members.size >= payload.limit) {
            created = false;
            full = true;
          } else {
            members.add(payload.member);
            created = true;
            full = false;
          }
          count = members.size;
          await txn.put("members", JSON.stringify([...members]));
        });
        return Response.json({ count, created, full });
      }
      case "remove-member": {
        await this.state.storage.transaction(async (txn) => {
          const members = new Set(
            readMembers(await txn.get<string>("members"))
          );
          members.delete(payload.member);
          await txn.put("members", JSON.stringify([...members]));
        });
        return Response.json({ ok: true });
      }
      default: {
        const unexpected: never = payload;
        throw new Error(
          `Unexpected identity operation: ${JSON.stringify(unexpected)}`
        );
      }
    }
  }
}
