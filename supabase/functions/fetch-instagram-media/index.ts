const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const GRAPH_API_BASE = "https://graph.facebook.com/v20.0";

interface InstagramMedia {
  id: string;
  media_type: "IMAGE" | "VIDEO" | "CAROUSEL_ALBUM";
  media_url: string;
  thumbnail_url?: string;
  permalink: string;
  caption?: string;
  timestamp: string;
  children?: { data: InstagramMedia[] };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "No authorization header" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body = await req.json().catch(() => ({}));
    const { username, access_token, limit = 25 } = body;

    if (!username) {
      return new Response(JSON.stringify({ error: "username obrigatório" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // If no access_token provided, try to get from user's connected account
    let token = access_token;

    if (!token) {
      // This would require a Supabase client - for now return mock structure
      return new Response(JSON.stringify({
        error: "access_token obrigatório para buscar mídia do Instagram",
        hint: "Conecte sua conta Instagram no painel ou forneça access_token"
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Step 1: Get Instagram Business Account ID from username
    // For competitor analysis, we need to search for the user
    const userResponse = await fetch(
      `${GRAPH_API_BASE}/${username}?fields=id,username,account_type,media_count&access_token=${token}`
    );

    const userData = await userResponse.json();
    if (!userData.id) {
      return new Response(JSON.stringify({
        error: "Usuário não encontrado ou token inválido",
        details: userData
      }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const igUserId = userData.id;

    // Step 2: Fetch media
    const mediaResponse = await fetch(
      `${GRAPH_API_BASE}/${igUserId}/media?fields=id,media_type,media_url,thumbnail_url,permalink,caption,timestamp,children{id,media_type,media_url,thumbnail_url}&limit=${limit}&access_token=${token}`
    );

    const mediaData = await mediaResponse.json();

    if (mediaData.error) {
      return new Response(JSON.stringify({
        error: "Erro ao buscar mídia do Instagram",
        details: mediaData.error
      }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Process media items
    const processedMedia: InstagramMedia[] = (mediaData.data || []).map((item: any) => ({
      id: item.id,
      media_type: item.media_type,
      media_url: item.media_url,
      thumbnail_url: item.thumbnail_url,
      permalink: item.permalink,
      caption: item.caption,
      timestamp: item.timestamp,
      children: item.children?.data ? item.children.data.map((child: any) => ({
        id: child.id,
        media_type: child.media_type,
        media_url: child.media_url,
        thumbnail_url: child.thumbnail_url,
        permalink: child.permalink || item.permalink,
        caption: child.caption,
        timestamp: child.timestamp || item.timestamp,
      })) : undefined,
    }));

    return new Response(JSON.stringify({
      success: true,
      username: userData.username,
      account_type: userData.account_type,
      media_count: userData.media_count,
      media: processedMedia,
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });

  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});