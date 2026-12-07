// Retired public endpoint for clients with a cached copy of the feedback board.
Deno.serve(() => Response.json({ error: "feedback_closed" }, { status: 410 }));
