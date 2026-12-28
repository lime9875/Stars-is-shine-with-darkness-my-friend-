async function verifySupabaseUser(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  if (!env || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;

  const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
  const res = await fetch(`${base}/auth/v1/user`, {
    headers: {
      'apikey': env.SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${token}`
    }
  });
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  return (user && user.id) ? user : null;
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

export async function handleAuth({ request, env }) {
  if (!env || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) {
    return jsonResp({ ok: false, error: 'إعدادات الخادم غير مكتملة.' }, 500);
  }
  const body = await request.json().catch(() => ({}));
  const mode = body.mode === 'signup' ? 'signup' : 'login';
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!email || password.length < 6) {
    return jsonResp({ ok: false, error: 'أدخل بريداً صحيحاً وكلمة مرور (6 أحرف على الأقل).' }, 400);
  }

  const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
  const endpoint = mode === 'signup' ? 'signup' : 'token?grant_type=password';
  const res = await fetch(`${base}/auth/v1/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': env.SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${env.SUPABASE_ANON_KEY}`
    },
    body: JSON.stringify({ email, password })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return jsonResp({ ok: false, error: data.msg || data.error_description || 'فشل المصادقة.' }, 401);
  }
  const session = data.session || (data.access_token ? data : null);
  const user = data.user || (session && session.user) || null;
  if (session && session.access_token && user) {
    return jsonResp({
      ok: true,
      session: { access_token: session.access_token },
      user: { id: user.id, email: user.email || email }
    });
  }
  return jsonResp({ ok: true, pendingConfirmation: true, message: 'تم إرسال رابط التفعيل إلى بريدك الإلكتروني.' });
}

export async function handleSessionStart({ request, env }) {
  const user = await verifySupabaseUser(request, env);
  if (!user) return jsonResp({ ok: false, error: 'غير مصرح.' }, 401);

  const body = await request.json().catch(() => ({}));
  const sessionId = 'sess_' + crypto.randomUUID();

  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
    const dbRes = await fetch(`${base}/rest/v1/psychsec_sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': env.SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Prefer': 'return=representation'
      },
      body: JSON.stringify({
        id: sessionId,
        user_id: user.id,
        mode: String(body.mode || 'full'),
        status: 'started'
      })
    });
    if (!dbRes.ok) {
      const errTxt = await dbRes.text().catch(() => '');
      return jsonResp({ ok: false, error: 'فشل إنشاء الجلسة في قاعدة البيانات', detail: errTxt }, 502);
    }
  }
  return jsonResp({ ok: true, sessionId });
}

export async function handleAiEnsemble({ request, env }) {
  const user = await verifySupabaseUser(request, env);
  if (!user) return jsonResp({ ok: false, error: 'يجب تسجيل الدخول أولاً.' }, 401);

  const body = await request.json().catch(() => ({}));
  const answer = body.answer || null;
  if (!answer || answer.choiceIndex === undefined || answer.choiceIndex === null) {
    return jsonResp({ ok: false, error: 'لا توجد إجابة صالحة للتحليل.' }, 400);
  }

  const models = [];
  const promptText = `حلل الإجابة التالية باختصار بالعربية بدون ذكر أسماء موديلات أو تشخيص طبي: ${JSON.stringify(answer)}`;

  if (env.ANTHROPIC_API_KEY) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5',
        max_tokens: 220,
        messages: [{ role: 'user', content: promptText }]
      })
    });
    if (r.ok) {
      const d = await r.json().catch(() => ({}));
      const txt = d?.content?.[0]?.text?.trim() || '';
      if (txt) models.push({ summary: txt });
    } else {
      console.error('Anthropic API error:', r.status);
    }
  }

  if (!models.length) {
    models.push({ summary: 'تم تسجيل الإجابة. التحليل غير دقيق بنسبة 100% ولا يُغني عن استشارة مختص.' });
  }

  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && body.sessionId) {
    const base = String(env.SUPABASE_URL).replace(/\/+$/, '');
    const dbRes = await fetch(`${base}/rest/v1/psychsec_answers?on_conflict=session_id,question_index`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': env.SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        session_id: String(body.sessionId),
        user_id: user.id,
        question_index: Number(answer.index ?? 0),
        axis: Number(answer.axis ?? 0),
        question_text: String(answer.question || ''),
        option_index: Number(answer.choiceIndex),
        option_text: String(answer.choice || ''),
        hesitation_ms: Number(answer.hesitationMs ?? 0),
        changes: Number(answer.changes ?? 0),
        rapid_flags: 0
      })
    });
    if (!dbRes.ok) {
      const errTxt = await dbRes.text().catch(() => '');
      return jsonResp({ ok: false, error: 'فشل حفظ الإجابة في قاعدة البيانات', detail: errTxt }, 502);
    }
  }

  return jsonResp({
    ok: true,
    disclaimer: 'التحليل غير دقيق بنسبة 100%، ولأي استشارة يرجى الرجوع إلى طبيب أو مختص.',
    models
  });
}
