/* Utilidades compartilhadas do telão e do celular. */
let TEMPO_MOSTRAR_LETRA = 3500;
let TEMPO_MOSTRAR_NUMERO = 5000;
if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('rapido')) {
  TEMPO_MOSTRAR_LETRA = 1200;
  TEMPO_MOSTRAR_NUMERO = 1600;
}

function esc(valor) {
  return String(valor ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

function avatarPadrao() {
  return 'data:image/svg+xml,' + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect fill='#4ecdc4' width='100' height='100'/><text x='50' y='62' text-anchor='middle' font-size='42'>👤</text></svg>"
  );
}

function srcSeguro(url) {
  if (typeof url !== 'string' || url.length < 8 || url.length > 600000) return avatarPadrao();
  if (url.startsWith('data:image/jpeg') || url.startsWith('data:image/png') || url.startsWith('data:image/webp') || url.startsWith('data:image/gif') || url.startsWith('https://')) {
    return url;
  }
  return avatarPadrao();
}

function novoId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function comTempo(promessa, ms) {
  const limite = ms || 12000;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TIMEOUT')), limite);
    Promise.resolve(promessa).then(
      (valor) => { clearTimeout(timer); resolve(valor); },
      (erro) => { clearTimeout(timer); reject(erro); }
    );
  });
}

function mensagemErro(erro) {
  const msg = String((erro && (erro.message || erro.code)) || erro || '');
  if (msg === 'SDK') return 'Não consegui carregar o jogo inteiro. Confira a internet e recarregue a página.';
  if (msg === 'TIMEOUT') return 'O telão não respondeu. Confira a internet e se o Bingo está aberto na TV.';
  return 'Algo deu errado. Tente de novo.';
}

function definirBanner(texto) {
  const banner = document.getElementById('bannerSistema');
  const paragrafo = document.getElementById('bannerSistemaTexto');
  if (!banner || !paragrafo) return;
  paragrafo.textContent = texto || '';
  banner.hidden = !texto;
}

function desenharCapa(origem, tamanho, qualidade) {
  const canvas = document.createElement('canvas');
  canvas.width = tamanho;
  canvas.height = tamanho;
  const ctx = canvas.getContext('2d');
  const min = Math.min(origem.width, origem.height);
  ctx.drawImage(origem, (origem.width - min) / 2, (origem.height - min) / 2, min, min, 0, 0, tamanho, tamanho);
  return canvas.toDataURL('image/jpeg', qualidade);
}

function lerArquivo(arquivo) {
  return new Promise((resolve, reject) => {
    const leitor = new FileReader();
    leitor.onload = () => resolve(leitor.result);
    leitor.onerror = () => reject(leitor.error || new Error('ARQUIVO'));
    leitor.readAsDataURL(arquivo);
  });
}

function carregarImagem(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('IMAGEM'));
    img.src = src;
  });
}

async function arquivoParaJpeg(arquivo, tamanho, qualidade) {
  if (!arquivo) return null;
  if (!arquivo.type || arquivo.type.indexOf('image/') !== 0) throw new Error('TIPO');
  if (arquivo.size > 8 * 1024 * 1024) throw new Error('ARQUIVO_GRANDE');
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(arquivo, { imageOrientation: 'from-image' });
      const url = desenharCapa(bitmap, tamanho, qualidade);
      if (bitmap.close) bitmap.close();
      return url;
    } catch (e) { /* navegadores antigos caem no leitor abaixo */ }
  }
  const data = await lerArquivo(arquivo);
  const img = await carregarImagem(data);
  return desenharCapa(img, tamanho, qualidade);
}

function mensagemFoto(erro) {
  const msg = String((erro && erro.message) || erro || '');
  if (msg === 'ARQUIVO_GRANDE') return 'Essa foto é grande demais. Escolha uma de até 8 MB.';
  if (msg === 'TIPO') return 'Escolha um arquivo de imagem.';
  return 'Não consegui ler essa foto. Tente outra.';
}

function criarAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!criarAudio.ctx || criarAudio.ctx.state === 'closed') criarAudio.ctx = new AudioCtx();
  if (criarAudio.ctx.state === 'suspended') criarAudio.ctx.resume();
  return criarAudio.ctx;
}

function urlJogador(salaId) {
  const url = new URL('jogador.html', location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('sala', salaId);
  const broker = new URLSearchParams(location.search).get('broker');
  if (broker) url.searchParams.set('broker', broker);
  return url.href;
}

function atualizarStatusConexao(ligado) {
  const el = document.getElementById('statusConexao');
  if (!el) return;
  el.textContent = ligado ? 'Conectado' : 'Conectando...';
  el.classList.toggle('ok', ligado);
  el.classList.toggle('ruim', !ligado);
}
