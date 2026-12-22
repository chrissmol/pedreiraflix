import { useEffect, useRef } from 'react'

/** Voltar do celular e do Fire TV (MainActivity chama webView.goBack(), sem tecla para o JS) fecha o menu, dialogo ou
 * painel aberto, em vez de trocar a pagina por baixo dele. Cada camada aberta e uma entrada do historico na mesma URL
 * (`pfMenu` = quantas camadas); fechar por outro caminho retira a entrada. */
const open: { close: () => void }[] = []
const marks = () => Number(history.state?.pfMenu ?? 0)
let scheduled = false
let removing = false // history.go() e assincrono: o popstate dele nao e um Voltar da pessoa
// Pagina inteira trocando (recarregar, link de fora) logo depois de fechar um menu: o history.go() cancelaria a troca.
let leaving = false
window.addEventListener('beforeunload', () => {
  leaving = true
  setTimeout(() => (leaving = false), 1000) // a troca nao aconteceu (download, aviso cancelado)
})
type Entry = Parameters<History['pushState']>
let below: Entry | null = null // troca de endereco feita com a camada aberta (categoria nos Filtros), para as entradas de baixo
let waiting: Entry | null = null // pagina nova pedida enquanto history.go() ainda corre: iria para o lugar errado
const push = history.pushState.bind(history)
const replace = history.replaceState.bind(history)

// Uma vez por rodada, depois de todos os efeitos: um menu que fecha abrindo um dialogo reaproveita a mesma entrada.
function sync() {
  scheduled = false
  if (removing || leaving) return
  const have = marks()
  for (let n = have + 1; n <= open.length; n++) push({ ...history.state, pfMenu: n }, '')
  if (have > open.length) {
    removing = true
    history.go(open.length - have)
  }
}
function schedule() {
  if (scheduled) return
  scheduled = true
  setTimeout(sync)
}

// main.tsx importa este arquivo antes do React: este ouvinte tem de rodar antes do que o roteador instala.
window.addEventListener('popstate', () => {
  if (below) {
    const [state, title, url] = below
    const n = marks()
    replace(n ? { ...state, pfMenu: n } : state, title, url)
    if (!n) below = null
  }
  if (removing) {
    removing = false
    if (waiting) push(...waiting)
    waiting = null
  } else for (const layer of open.slice(marks()).reverse()) layer.close()
  schedule() // Avancar ate a entrada de um menu ja fechado: sai dela
})

// Item de menu que leva a outra pagina troca a entrada do menu. Empilhada em cima, o Voltar passaria pela pagina de
// antes duas vezes.
history.pushState = (...entry) => {
  if (removing) waiting = entry
  else if (marks()) {
    below = null
    replace(...entry)
  } else push(...entry)
}
history.replaceState = (state, title, url) => {
  if (marks()) {
    below = [state, title, url]
    state = { ...state, pfMenu: marks() }
  }
  replace(state, title, url)
}

export function useBackClose(isOpen: boolean, onClose: () => void) {
  const latest = useRef(onClose)
  useEffect(() => {
    latest.current = onClose
  })
  useEffect(() => {
    if (!isOpen) return
    const layer = { close: () => latest.current() }
    open.push(layer)
    schedule()
    return () => {
      open.splice(open.indexOf(layer), 1)
      schedule()
    }
  }, [isOpen])
}
