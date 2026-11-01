import type { Activity } from "./model"

/** A pending question/approval always wins over tool progress or an ordinary stop. */
export function activityWithPending(
  activity: Activity | null,
  pending: boolean,
): Activity | null {
  return pending ? "asking" : activity
}
