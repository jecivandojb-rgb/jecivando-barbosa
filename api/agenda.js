'use strict';
/*
 * api/agenda.js — Proxy seguro do agendamento online (site → VitaNutri).
 *
 * O navegador fala SOMENTE com esta função (mesma origem do site).
 * A chave de API do VitaNutri fica na variável de ambiente
 * VITANUTRI_API_KEY (Vercel → projeto site-jecivando → Settings →
 * Environment Variables) e NUNCA aparece no HTML/JS da página.
 *
 * Rotas (tudo nesta mesma função, pelo parâmetro "acao"):
 *   GET  /api/agenda?acao=profissionais
 *   GET  /api/agenda?acao=disponibilidade&profissional_id=&local_id=&de=&ate=
 *     → cada horário traz também o "status" da vitrine de escassez
 *       ("livre" | "escasso" | "ocupado"), repassado da API; resposta
 *       antiga sem o campo segue sem ele e o widget trata como livre.
 *   POST /api/agenda  { acao:"criar", profissional_id, local_id, servico,
 *                       data, hora, paciente:{nome,whatsapp,nascimento},
 *                       observacao }
 *     → devolve o agendamento e, quando a conta cobra antecipado, os
 *       campos da reserva: pagamento_url, reserva_expira_em (ISO) e
 *       valor_antecipado (número, em reais) — com status
 *       "aguardando_pagamento" dentro do agendamento.
 *
 * Sem a env VITANUTRI_API_KEY, responde 503 { erro:"sem_chave" } —
 * é o sinal de que falta cadastrar a chave na Vercel.
 */

var BASE = 'https://vitanutri.app.br/api/integracao/agenda';

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function indisponivel(res, detalhe) {
  // Problema de configuração do site (chave inválida, plano, etc.):
  // registra no log do servidor e mostra ao visitante só o genérico.
  if (detalhe) console.error('[agenda] indisponivel:', detalhe);
  return json(res, 503, {
    ok: false,
    erro: 'indisponivel',
    mensagem: 'O agendamento online está indisponível no momento. Você pode marcar pelo WhatsApp.'
  });
}

async function chamar(chave, caminho, opcoes) {
  var init = {
    method: (opcoes && opcoes.method) || 'GET',
    headers: {
      'Authorization': 'Bearer ' + chave,
      'Content-Type': 'application/json'
    }
  };
  if (opcoes && opcoes.body) init.body = JSON.stringify(opcoes.body);
  var r = await fetch(BASE + caminho, init);
  var corpo = null;
  try { corpo = await r.json(); } catch (e) { corpo = null; }
  return { status: r.status, corpo: corpo };
}

/* Traduz o erro da API do VitaNutri sem vazar chave nem detalhes internos. */
function traduzErro(res, up) {
  var corpo = up.corpo || {};
  var erro = corpo.erro || '';
  if (up.status === 401 || erro === 'nao_autorizado') {
    return indisponivel(res, 'chave recusada pela API (401)');
  }
  if (erro === 'plano_insuficiente') {
    return indisponivel(res, 'conta fora dos planos com integração (403)');
  }
  if (erro === 'agendamento_online_desativado') {
    return json(res, 403, {
      ok: false,
      erro: erro,
      mensagem: 'O agendamento online está pausado no momento. Fale pelo WhatsApp para marcar sua consulta.'
    });
  }
  if (up.status === 429 || erro === 'limite_excedido') {
    return json(res, 429, {
      ok: false,
      erro: 'limite_excedido',
      mensagem: 'Muitas tentativas em seguida. Espere um minutinho e tente de novo.'
    });
  }
  if (up.status === 400 || up.status === 404 || up.status === 409 || up.status === 422) {
    var saida = {
      ok: false,
      erro: erro || 'dados_invalidos',
      mensagem: corpo.mensagem || 'Não foi possível concluir. Confira os dados e tente de novo.'
    };
    // Só os campos que o visitante usa para se corrigir:
    if (Array.isArray(corpo.proximos_livres)) saida.proximos_livres = corpo.proximos_livres;
    if (Array.isArray(corpo.servicos)) saida.servicos = corpo.servicos;
    if (corpo.local_do_horario) saida.local_do_horario = corpo.local_do_horario;
    return json(res, up.status, saida);
  }
  return json(res, 502, {
    ok: false,
    erro: 'falha',
    mensagem: 'Algo falhou ao falar com a agenda. Tente de novo em instantes.'
  });
}

function lerCorpo(req) {
  if (req.body) {
    if (typeof req.body === 'object') return Promise.resolve(req.body);
    try { return Promise.resolve(JSON.parse(req.body)); } catch (e) { return Promise.resolve({}); }
  }
  return new Promise(function (resolve) {
    var partes = [];
    req.on('data', function (p) { partes.push(p); });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(partes).toString('utf8') || '{}')); }
      catch (e) { resolve({}); }
    });
    req.on('error', function () { resolve({}); });
  });
}

var RE_DATA = /^\d{4}-\d{2}-\d{2}$/;
var RE_HORA = /^\d{2}:\d{2}$/;

module.exports = async function handler(req, res) {
  var chave = process.env.VITANUTRI_API_KEY;
  if (!chave) {
    return json(res, 503, {
      ok: false,
      erro: 'sem_chave',
      mensagem: 'O agendamento online ainda não foi ativado neste site.'
    });
  }

  try {
    var url = new URL(req.url, 'http://localhost');
    var acao = url.searchParams.get('acao') || '';

    /* ---------- profissionais / locais / serviços ---------- */
    if (req.method === 'GET' && acao === 'profissionais') {
      var up1 = await chamar(chave, '/profissionais');
      if (!up1.corpo || !up1.corpo.ok) return traduzErro(res, up1);
      return json(res, 200, {
        ok: true,
        profissionais: (up1.corpo.profissionais || []).map(function (p) {
          return { id: p.id, nome: p.nome, especialidade: p.especialidade || '', duracao_min: p.duracao_min || null };
        }),
        locais: (up1.corpo.locais || []).map(function (l) {
          return { id: l.id, nome: l.nome, endereco: l.endereco || '', cidade: l.cidade || '', uf: l.uf || '', principal: !!l.principal };
        }),
        servicos: (up1.corpo.servicos || []).map(function (s) {
          return { nome: s.nome };
        })
      });
    }

    /* ---------- disponibilidade ---------- */
    if (req.method === 'GET' && acao === 'disponibilidade') {
      var qs = new URLSearchParams();
      var pid = url.searchParams.get('profissional_id');
      var lid = url.searchParams.get('local_id');
      var de = url.searchParams.get('de');
      var ate = url.searchParams.get('ate');
      if (pid) qs.set('profissional_id', pid);
      if (lid) qs.set('local_id', lid);
      if (de) {
        if (!RE_DATA.test(de)) return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Data inicial inválida.' });
        qs.set('de', de);
      }
      if (ate) {
        if (!RE_DATA.test(ate)) return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Data final inválida.' });
        qs.set('ate', ate);
      }
      var up2 = await chamar(chave, '/disponibilidade?' + qs.toString());
      if (!up2.corpo || !up2.corpo.ok) return traduzErro(res, up2);
      return json(res, 200, {
        ok: true,
        de: up2.corpo.de,
        ate: up2.corpo.ate,
        profissionais: (up2.corpo.profissionais || []).map(function (p) {
          return {
            profissional_id: p.profissional_id,
            nome: p.nome,
            dias: (p.dias || []).map(function (d) {
              return {
                data: d.data,
                horarios: (d.horarios || []).map(function (h) {
                  var saida = { hora: h.hora, inicio: h.inicio, fim: h.fim, local_id: h.local_id || null, local_nome: h.local_nome || '' };
                  // Status da vitrine (escassez): repassa só os valores
                  // conhecidos; sem status na origem, o campo não sai
                  // e o widget trata o horário como livre (compatível).
                  if (h.status === 'livre' || h.status === 'escasso' || h.status === 'ocupado') saida.status = h.status;
                  return saida;
                })
              };
            })
          };
        })
      });
    }

    /* ---------- criar agendamento ---------- */
    if (req.method === 'POST') {
      var corpo = await lerCorpo(req);
      if (corpo.acao !== 'criar') {
        return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Ação não reconhecida.' });
      }
      var pac = corpo.paciente || {};
      var nome = String(pac.nome || '').trim();
      var whatsapp = String(pac.whatsapp || '').replace(/\D/g, '');
      var nascimento = pac.nascimento ? String(pac.nascimento) : '';
      if (!corpo.profissional_id || !RE_DATA.test(String(corpo.data || '')) || !RE_HORA.test(String(corpo.hora || ''))) {
        return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Escolha o profissional, o dia e o horário.' });
      }
      if (nome.length < 2) {
        return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Diga o seu nome.' });
      }
      if (whatsapp.length < 10 || whatsapp.length > 15) {
        return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Confira o WhatsApp (DDD + número).' });
      }
      if (nascimento && !RE_DATA.test(nascimento)) {
        return json(res, 400, { ok: false, erro: 'dados_invalidos', mensagem: 'Data de nascimento inválida.' });
      }
      var envio = {
        profissional_id: corpo.profissional_id,
        data: corpo.data,
        hora: corpo.hora,
        paciente: { nome: nome, whatsapp: whatsapp },
        observacao: String(corpo.observacao || '').slice(0, 500)
      };
      if (corpo.local_id) envio.local_id = corpo.local_id;
      if (corpo.servico) envio.servico = String(corpo.servico);
      if (nascimento) envio.paciente.nascimento = nascimento;

      var up3 = await chamar(chave, '/agendamentos', { method: 'POST', body: envio });
      if (!up3.corpo || !up3.corpo.ok) return traduzErro(res, up3);
      var ag = up3.corpo.agendamento || {};
      return json(res, 201, {
        ok: true,
        agendamento: {
          id: ag.id, status: ag.status, inicio: ag.inicio, fim: ag.fim,
          local_id: ag.local_id || null, local_nome: ag.local_nome || ''
        },
        confirm_url: up3.corpo.confirm_url || '',
        // Reserva de antecipação (só vêm preenchidos quando a conta
        // cobra antecipado e o agendamento nasce "aguardando_pagamento"):
        pagamento_url: up3.corpo.pagamento_url || '',
        reserva_expira_em: up3.corpo.reserva_expira_em || '',
        valor_antecipado: (typeof up3.corpo.valor_antecipado === 'number') ? up3.corpo.valor_antecipado : null
      });
    }

    return json(res, 405, { ok: false, erro: 'metodo_nao_permitido', mensagem: 'Método não permitido.' });
  } catch (e) {
    console.error('[agenda] falha inesperada:', e && e.message);
    return json(res, 502, { ok: false, erro: 'falha', mensagem: 'Algo falhou ao falar com a agenda. Tente de novo em instantes.' });
  }
};
