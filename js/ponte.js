/* Ponte do Bingo: liga a TV aos celulares sem Firebase, sem conta e sem custo.
   A TV guarda a partida inteira (no próprio navegador) e manda em tudo.
   Os celulares mandam as jogadas e recebem o estado por servidores MQTT públicos.
   Usa 3 servidores ao mesmo tempo: se um cair, os outros seguem.
   Tudo passa cifrado com uma chave que sai do código da sala, que só está no QR code.
   Oferece o mesmo jeito de usar do Firebase: ref().on/once/set/update/push/remove. */
(function (global) {
  'use strict';

  const LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  const PARAMS = new URLSearchParams(location.search);
  const BROKERS = LOCAL && PARAMS.get('broker') ? PARAMS.get('broker').split(',') : [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://public.cloud.shiftr.io:443/'       // porta comum: passa em redes que bloqueiam as outras duas
  ];
  const ACESSO = { 'wss://public.cloud.shiftr.io:443/': { username: 'public', password: 'public' } };   // acesso aberto do próprio servidor
  const NS = 'bingofamilia1/';
  const GUARDADO = 'bingo_tv_v2';
  const REENVIO = 2000;      // jogada sem confirmação é mandada de novo
  const BATIDA = 12000;      // a TV repete o estado neste intervalo
  const TV_SUMIU = 40000;    // sem notícia da TV por este tempo, o celular avisa

  /* ---------- utilidades ---------- */
  function rid(n) {
    const a = 'abcdefghijkmnpqrstuvwxyz23456789';
    let s = '';
    crypto.getRandomValues(new Uint8Array(n)).forEach((x) => { s += a[x % 32]; });
    return s;
  }
  function idTempo() { return Date.now().toString(36) + rid(6); }
  function partes(p) { return String(p || '').split('/').filter(Boolean); }
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  // o Firebase não guarda null nem lista vazia; aqui é igual
  function limpar(v) {
    if (v === null || v === undefined) return undefined;
    if (typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.length ? v.map((x) => { const y = limpar(x); return y === undefined ? null : y; }) : undefined;
    const o = {};
    Object.keys(v).forEach((k) => { const y = limpar(v[k]); if (y !== undefined) o[k] = y; });
    return Object.keys(o).length ? o : undefined;
  }
  function ler(obj, ps) {
    let c = obj;
    for (const k of ps) {
      if (c === null || c === undefined || typeof c !== 'object') return undefined;
      c = c[k];
    }
    return c;
  }
  function gravar(raiz, ps, v) {
    let c = raiz;
    for (let i = 0; i < ps.length - 1; i++) {
      if (c[ps[i]] === null || c[ps[i]] === undefined || typeof c[ps[i]] !== 'object') {
        if (v === undefined) return;
        c[ps[i]] = {};
      }
      c = c[ps[i]];
    }
    const k = ps[ps.length - 1];
    if (v === undefined) delete c[k]; else c[k] = v;
  }
  function semFoto(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(semFoto);
    const o = {};
    Object.keys(v).forEach((k) => { if (k !== 'foto' && k !== 'premio') o[k] = semFoto(v[k]); });
    return o;
  }
  function foto(chave, v) {
    const val = v === undefined ? null : v;
    return { key: chave, val: () => clone(val), exists: () => val !== null };
  }

  /* ---------- cifra ---------- */
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const segredos = {};
  function segredo(salaId) {
    if (!segredos[salaId]) {
      segredos[salaId] = (async () => {
        const t = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('bingo-topico:' + salaId)));
        const k = await crypto.subtle.digest('SHA-256', enc.encode('bingo-chave:' + salaId));
        return {
          topico: Array.from(t.slice(0, 12)).map((b) => b.toString(16).padStart(2, '0')).join(''),
          chave: await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt', 'decrypt'])
        };
      })();
    }
    return segredos[salaId];
  }
  function paraB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
    return btoa(s);
  }
  function deB64(t) { return Uint8Array.from(atob(t), (c) => c.charCodeAt(0)); }
  async function fechar(chave, obj) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, chave, enc.encode(JSON.stringify(obj))));
    const tudo = new Uint8Array(12 + ct.length);
    tudo.set(iv); tudo.set(ct, 12);
    return rid(12) + '.' + paraB64(tudo);
  }
  async function abrir(chave, texto) {
    const tudo = deB64(texto.slice(texto.indexOf('.') + 1));
    const claro = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: tudo.slice(0, 12) }, chave, tudo.slice(12));
    return JSON.parse(dec.decode(claro));
  }

  /* ---------- servidores ---------- */
  const clientes = [];
  const assinaturas = {};           // topico completo -> {chave, aoReceber}
  const vistos = new Set();
  let aoConectar = () => {};
  let aoMudarRede = () => {};
  let filaSaida = Promise.resolve();
  let filaEntrada = Promise.resolve();

  function conectado() { return clientes.some((c) => c.connected); }
  function ligarServidores() {
    if (clientes.length) return;
    if (!global.mqtt || typeof global.mqtt.connect !== 'function') throw new Error('SDK');
    BROKERS.forEach((url) => {
      let c;
      try {
        c = global.mqtt.connect(url, Object.assign({ clientId: 'bingo' + rid(12), clean: true, resubscribe: false, reconnectPeriod: 3000, connectTimeout: 10000, keepalive: 25 }, ACESSO[url]));
      } catch (e) { return; }
      clientes.push(c);
      c.on('connect', () => {
        const topicos = Object.keys(assinaturas);
        if (topicos.length) c.subscribe(topicos, { qos: 0 }, () => aoConectar());
        else aoConectar();
        aoMudarRede();
      });
      c.on('close', () => aoMudarRede());
      c.on('error', () => {});
      c.on('message', (topico, corpo) => {
        const texto = String(corpo || '');
        const a = assinaturas[topico];
        const ponto = texto.indexOf('.');
        if (!a || ponto < 1) return;
        const m = texto.slice(0, ponto);
        if (vistos.has(m)) return;
        vistos.add(m);
        if (vistos.size > 5000) vistos.delete(vistos.values().next().value);
        filaEntrada = filaEntrada.then(() => abrir(a.chave, texto)).then(a.aoReceber).catch(() => {});
      });
    });
  }
  async function assinar(salaId, fim, aoReceber) {
    const s = await segredo(salaId);
    const topico = NS + s.topico + fim;
    assinaturas[topico] = { chave: s.chave, aoReceber: aoReceber };
    clientes.forEach((c) => { if (c.connected) c.subscribe(topico, { qos: 0 }); });
  }
  function publicar(salaId, fim, obj, guardar) {
    filaSaida = filaSaida.then(async () => {
      const s = await segredo(salaId);
      const texto = obj === null ? '' : await fechar(s.chave, obj);
      clientes.forEach((c) => { if (c.connected) c.publish(NS + s.topico + fim, texto, { qos: 0, retain: !!guardar }); });
    }).catch(() => {});
    return filaSaida;
  }

  /* ---------- parte comum: árvore, avisos e referências ---------- */
  let raiz = { salas: {}, jogadores: {} };
  let ouvintes = [];
  let avisoMarcado = false;
  let conhecido = () => true;       // no celular, só avisa depois da primeira notícia da TV
  let escrever = () => Promise.resolve();
  let esperas = [];

  function avisar() {
    if (avisoMarcado) return;
    avisoMarcado = true;
    Promise.resolve().then(() => {
      avisoMarcado = false;
      esperas = esperas.filter((e) => {
        if (!conhecido(e.ps)) return true;
        e.ok(foto(e.ps[e.ps.length - 1], ler(raiz, e.ps)));
        return false;
      });
      ouvintes.slice().forEach((o) => {
        if (o.ps[0] === '.info') {
          const agora = redeOk();
          if (o.ultimo !== agora) { o.ultimo = agora; o.cb(foto('connected', agora)); }
          return;
        }
        if (!conhecido(o.ps)) return;
        const v = ler(raiz, o.ps);
        try {
          if (o.evento === 'child_added') {
            Object.keys(v || {}).forEach((k) => {
              if (o.vistos.has(k)) return;
              o.vistos.add(k);
              o.cb(foto(k, v[k]));
            });
          } else {
            const s = JSON.stringify(v === undefined ? null : v);
            if (s === o.ultimo) return;
            o.ultimo = s;
            o.cb(foto(o.ps[o.ps.length - 1], v));
          }
        } catch (e) { console.error(e); }
      });
    });
  }
  let redeOk = conectado;

  function Ref(caminho) { this.ps = partes(caminho); this.caminho = this.ps.join('/'); }
  Ref.prototype = {
    child(p) { return new Ref(this.caminho + '/' + p); },
    set(v) { return escrever([{ ps: this.ps, v: limpar(clone(v === undefined ? null : v)) }]); },
    remove() { return escrever([{ ps: this.ps, v: undefined }]); },
    update(obj) { return escrever(Object.keys(obj).map((k) => ({ ps: this.ps.concat(partes(k)), v: limpar(clone(obj[k])) }))); },
    push(v) { return escrever([{ ps: this.ps.concat(idTempo()), v: limpar(clone(v)) }]); },
    once() {
      return new Promise((ok) => { esperas.push({ ps: this.ps, ok: ok }); avisar(); });
    },
    on(evento, cb) {
      ouvintes.push({ ps: this.ps, evento: evento, cb: cb, vistos: new Set(), ultimo: undefined });
      avisar();
      return cb;
    },
    off(evento, cb) {
      ouvintes = ouvintes.filter((o) => !(o.ps.join('/') === this.caminho && o.evento === evento && (!cb || o.cb === cb)));
    }
  };

  /* ---------- TV ---------- */
  function abrirTv() {
    const epoca = Date.now();
    let versao = 0;
    let recebidos = {};             // jogador -> sessão -> número da última jogada aplicada
    const foraDeOrdem = {};
    const ultimoS = {};
    const pendS = {};
    const pendJ = {};
    let salvarEm = null;

    try {
      const g = JSON.parse(localStorage.getItem(GUARDADO) || 'null');
      if (g && g.salas) { raiz = { salas: g.salas, jogadores: g.jogadores || {} }; recebidos = g.recebidos || {}; }
    } catch (e) { /* começa vazio */ }
    // salas encerradas há mais de um dia saem da memória
    Object.keys(raiz.salas).forEach((id) => {
      const s = raiz.salas[id];
      if (!s || (!s.ativa && Date.now() - (s.criadaEm || 0) > 86400000)) delete raiz.salas[id];
    });

    function salvarJa() {
      clearTimeout(salvarEm); salvarEm = null;
      const tudo = { salas: raiz.salas, jogadores: raiz.jogadores, recebidos: recebidos };
      try { localStorage.setItem(GUARDADO, JSON.stringify(tudo)); }
      catch (e) { try { localStorage.setItem(GUARDADO, JSON.stringify(semFoto(tudo))); } catch (e2) { /* segue na memória */ } }
    }
    function salvar() { if (!salvarEm) salvarEm = setTimeout(salvarJa, 200); }

    function retratoSala(id) {
      const s = raiz.salas[id];
      if (!s) return { ativa: false };
      const o = semFoto(s);
      delete o.reacoes; delete o.alertasBingo; delete o.numeroPendente;
      o.totalJogadores = Object.keys(raiz.jogadores).filter((p) => raiz.jogadores[p] && raiz.jogadores[p].salaId === id).length;
      return o;
    }
    function mandarSala(id, forcar) {
      const val = retratoSala(id);
      const s = JSON.stringify(val);
      if (!forcar && ultimoS[id] === s) return;
      ultimoS[id] = s;
      publicar(id, '/s', { e: epoca, v: ++versao, val: val }, true);
    }
    function mandarSalaLogo(id, forcar) {
      if (forcar) ultimoS[id] = null;
      if (!pendS[id]) pendS[id] = setTimeout(() => { delete pendS[id]; mandarSala(id); }, 60);
    }
    function mandarJogador(salaId, pid) {
      if (pendJ[pid]) return;
      pendJ[pid] = setTimeout(() => {
        delete pendJ[pid];
        const j = raiz.jogadores[pid];
        publicar(salaId, '/j/' + pid, { e: epoca, v: ++versao, val: j ? semFoto(j) : null, ok: recebidos[pid] || {} }, true);
      }, 60);
    }
    function ouvirSala(id) {
      return assinar(id, '/o', (msg) => receber(id, msg));
    }

    escrever = (ops) => {
      const antes = raiz.jogadores;
      ops.forEach((op) => {
        const ps = op.ps;
        if (ps[0] === 'salas') {
          const ids = ps[1] ? [ps[1]] : Object.keys(raiz.salas);
          const nova = ps[1] && !raiz.salas[ps[1]] && op.v !== undefined;
          if (ps.length === 1) raiz.salas = op.v || {}; else gravar(raiz, ps, op.v);
          if (nova) ouvirSala(ps[1]);
          ids.forEach((id) => mandarSalaLogo(id));
        } else if (ps[0] === 'jogadores') {
          const ids = ps[1] ? [ps[1]] : Object.keys(raiz.jogadores);
          const donos = ids.map((pid) => (antes[pid] || {}).salaId);
          if (ps.length === 1) raiz.jogadores = op.v || {};
          else if (ps.length === 2 || raiz.jogadores[ps[1]]) gravar(raiz, ps, op.v);
          ids.forEach((pid, i) => {
            const sala = donos[i] || (raiz.jogadores[pid] || {}).salaId;
            if (sala) { mandarJogador(sala, pid); mandarSalaLogo(sala); }
            if (!raiz.jogadores[pid]) delete recebidos[pid];
          });
        }
      });
      salvar();
      avisar();
      return Promise.resolve();
    };

    // jogadas dos celulares, sempre na ordem em que foram feitas
    function receber(salaId, msg) {
      if (!msg || !raiz.salas[salaId]) return;
      if (msg.ola) {
        mandarSalaLogo(salaId, true);
        if (msg.p) mandarJogador(salaId, msg.p);
        return;
      }
      const pid = msg.p;
      if (typeof pid !== 'string' || !msg.ss || !msg.n || !msg.op) return;
      const dono = raiz.jogadores[pid];
      if (dono && dono.salaId !== salaId) return;
      const r = recebidos[pid] = recebidos[pid] || {};
      const chave = pid + '|' + msg.ss;
      const fila = foraDeOrdem[chave] = foraDeOrdem[chave] || {};
      if (msg.n > (r[msg.ss] || 0)) fila[msg.n] = msg.op;
      while (fila[(r[msg.ss] || 0) + 1]) {
        const n = (r[msg.ss] || 0) + 1;
        aplicar(salaId, pid, fila[n]);
        delete fila[n];
        r[msg.ss] = n;
      }
      const sessoes = Object.keys(r);
      if (sessoes.length > 6) delete r[sessoes[0]];
      mandarJogador(salaId, pid);
      salvar();
      avisar();
    }
    function aplicar(salaId, pid, op) {
      const j = raiz.jogadores[pid];
      if (op.t === 'entrar') {
        const v = op.v || {};
        const ok = typeof v.foto === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(v.foto) && v.foto.length < 120000;
        raiz.jogadores[pid] = {
          salaId: salaId, nome: String(v.nome || '').slice(0, 30), sobrenome: String(v.sobrenome || '').slice(0, 40),
          cartelas: Array.isArray(v.cartelas) ? v.cartelas.slice(0, 10) : [], gritouBingo: false, entradaEm: Date.now()
        };
        if (ok) raiz.jogadores[pid].foto = v.foto;
        mandarSalaLogo(salaId);
        return;
      }
      if (!j) return;
      if (op.t === 'marcar' && j.cartelas && j.cartelas[op.c] && Array.isArray(op.v)) {
        j.cartelas[op.c].marcados = op.v.map(Number).filter((n) => n >= 0 && n <= 75).slice(0, 26);
        return;
      }
      if (op.t === 'reagir') {
        const r = { nome: j.nome, jogadorId: pid, numero: Number(op.v) || 0, timestamp: Date.now() };
        publicar(salaId, '/r', { nome: r.nome, jogadorId: pid });
        if (j.foto) r.foto = j.foto;
        const k = idTempo();
        gravar(raiz, ['salas', salaId, 'reacoes', k], r);
        setTimeout(() => { gravar(raiz, ['salas', salaId, 'reacoes', k], undefined); }, 6000);
        return;
      }
      if (op.t === 'gritar') {
        const c = Number(op.c) || 0;
        const abertos = ler(raiz, ['salas', salaId, 'alertasBingo']) || {};
        j.gritouBingo = true; j.cartelaVencedora = c; delete j.ultimoResultado;
        if (Object.keys(abertos).some((k) => abertos[k].jogadorId === pid)) return;
        const a = { jogadorId: pid, jogadorNome: (j.nome + ' ' + j.sobrenome).trim(), cartelaIndex: c, timestamp: Date.now() };
        if (j.foto) a.foto = j.foto;
        gravar(raiz, ['salas', salaId, 'alertasBingo', idTempo()], a);
      }
    }

    aoMudarRede = avisar;
    aoConectar = () => { Object.keys(raiz.salas).forEach((id) => { if (raiz.salas[id].ativa) mandarSalaLogo(id, true); }); };
    Object.keys(raiz.salas).forEach(ouvirSala);
    ligarServidores();
    setInterval(() => { Object.keys(raiz.salas).forEach((id) => { if (raiz.salas[id].ativa) mandarSala(id, true); }); }, BATIDA);
    global.addEventListener('pagehide', salvarJa);
    return { ref: (p) => new Ref(p), salvarJa: salvarJa };
  }

  /* ---------- celular ---------- */
  function abrirCelular(salaId) {
    const sessao = rid(8);
    let pid = null;
    let n = 0;
    let verS = null;
    let verJ = null;
    let temS = false;
    let temJ = false;
    let ultimaNoticia = 0;
    let minhaFoto = null;
    let pendentes = [];

    const maisNovo = (a, b) => !b || a.e > b.e || (a.e === b.e && a.v > b.v);
    const local = {
      entrar: (op) => { raiz.jogadores[pid] = Object.assign({}, clone(op.v), { salaId: salaId }); },
      marcar: (op) => { const c = ler(raiz, ['jogadores', pid, 'cartelas', op.c]); if (c) c.marcados = clone(op.v); },
      gritar: (op) => { const j = raiz.jogadores[pid]; if (j) { j.gritouBingo = true; j.cartelaVencedora = op.c; } },
      reagir: () => {}
    };
    function mandar(p) {
      p.em = Date.now();
      publicar(salaId, '/o', { p: pid, ss: sessao, n: p.n, op: p.op });
    }
    function jogada(op) {
      return new Promise((ok) => {
        const p = { n: ++n, op: op, ok: ok, em: 0 };
        pendentes.push(p);
        local[op.t](op);
        mandar(p);
        avisar();
      });
    }
    function ola() { publicar(salaId, '/o', { ola: 1, p: pid }); }
    function assinarJogador() {
      return assinar(salaId, '/j/' + pid, (msg) => {
        if (!msg || !maisNovo(msg, verJ)) return;
        verJ = msg; temJ = true; ultimaNoticia = Date.now();
        const feito = (msg.ok || {})[sessao] || 0;
        pendentes = pendentes.filter((p) => { if (p.n <= feito) { p.ok(); return false; } return true; });
        if (msg.val) {
          raiz.jogadores[pid] = msg.val;
          if (minhaFoto) raiz.jogadores[pid].foto = minhaFoto;
        } else delete raiz.jogadores[pid];
        pendentes.forEach((p) => local[p.op.t](p.op));
        avisar();
      });
    }

    conhecido = (ps) => (ps[0] === 'salas' ? temS : ps[0] === 'jogadores' ? temJ : true);
    redeOk = () => conectado() && temS && Date.now() - ultimaNoticia < TV_SUMIU;
    aoMudarRede = avisar;
    aoConectar = ola;

    assinar(salaId, '/s', (msg) => {
      if (!msg || !msg.val) return;
      ultimaNoticia = Date.now();
      if (!maisNovo(msg, verS)) return;
      verS = msg; temS = true;
      raiz.salas[salaId] = msg.val;
      avisar();
    });
    assinar(salaId, '/r', (r) => {
      if (!r || r.jogadorId === pid) return;
      ouvintes.forEach((o) => { if (o.evento === 'child_added' && o.ps[2] === 'reacoes') o.cb(foto(idTempo(), { nome: r.nome, jogadorId: r.jogadorId, timestamp: Date.now() })); });
    });
    ligarServidores();
    let voltas = 0;
    setInterval(() => {
      const agora = Date.now();
      pendentes.slice(0, 30).forEach((p) => { if (agora - p.em > REENVIO) mandar(p); });
      if (++voltas % 4 === 0 && !redeOk()) ola();
      avisar();
    }, 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) ola(); });

    return {
      ref: (p) => new Ref(p),
      usarJogador: (id) => { pid = id; verJ = null; temJ = false; return assinarJogador().then(ola); },
      entrar: (id, v) => {
        minhaFoto = v.foto || null;
        if (pid !== id) { pid = id; verJ = null; assinarJogador(); }
        temJ = true;
        return jogada({ t: 'entrar', v: v });
      },
      desistir: () => { pendentes = []; pid = null; temJ = false; raiz.jogadores = {}; },
      marcar: (c, marcados) => jogada({ t: 'marcar', c: c, v: marcados.slice() }),
      reagir: (numero) => jogada({ t: 'reagir', v: numero }),
      gritar: (c) => jogada({ t: 'gritar', c: c }),
      telaoSumiu: () => temS && Date.now() - ultimaNoticia > TV_SUMIU
    };
  }

  global.Ponte = { abrirTv: abrirTv, abrirCelular: abrirCelular, idSala: () => rid(16), conectado: conectado, _raiz: () => raiz };
})(window);
