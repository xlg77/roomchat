import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false, autoRefreshToken: false } },
);

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  try {
    const { data: jobs, error } = await supabase
      .from("chat_image_cleanup_queue")
      .select("id, bucket, object_path")
      .order("id", { ascending: true })
      .limit(100);
    if (error) throw error;
    if (!jobs?.length) return Response.json({ processed: 0, pending: 0 });

    const buckets = new Map<string, typeof jobs>();
    for (const job of jobs) {
      const group = buckets.get(job.bucket) ?? [];
      group.push(job);
      buckets.set(job.bucket, group);
    }

    const completedIds: number[] = [];
    for (const [bucket, batch] of buckets) {
      const paths = [...new Set(batch.map((job) => job.object_path))];
      const { error: removeError } = await supabase.storage.from(bucket).remove(paths);
      if (removeError) {
        console.error("Storage cleanup failed", { bucket, count: paths.length, error: removeError.message });
        continue;
      }
      completedIds.push(...batch.map((job) => job.id));
    }

    if (completedIds.length) {
      const { error: deleteError } = await supabase
        .from("chat_image_cleanup_queue")
        .delete()
        .in("id", completedIds);
      if (deleteError) throw deleteError;
    }
    return Response.json({ processed: completedIds.length, pending: jobs.length - completedIds.length });
  } catch (error) {
    console.error("Chat image cleanup failed", error);
    return Response.json({ error: "Cleanup failed; queued items will be retried." }, { status: 500 });
  }
});

