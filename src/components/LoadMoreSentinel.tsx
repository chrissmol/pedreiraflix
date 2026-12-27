import { useEffect, useRef } from 'react'
import type { CategoryGroup } from '../hooks/useCatalog'

interface LoadMoreSentinelProps {
  groups: CategoryGroup<unknown>[]
  hasMore: boolean
  loadMore: () => void
}

/** Fim da lista de fileiras: quando chega perto da tela, busca mais uma leva de categorias. So pede quando a leva anterior
 * terminou (sem isto, rolar uma vez puxava o catalogo todo). A chave refaz a observacao a cada leva: se as novas fileiras
 * vieram vazias e o fim continua a vista, pede a proxima. */
export default function LoadMoreSentinel({ groups, hasMore, loadMore }: LoadMoreSentinelProps) {
  const ref = useRef<HTMLDivElement>(null)
  // Onde o fim da lista estava no ultimo pedido: se a leva nao fez a lista crescer (fileiras por genero so ganham titulos),
  // o fim continua a vista e pedir de novo puxaria o catalogo todo sem ninguem rolar.
  const lastEnd = useRef<number | null>(null)
  const busy = groups.some((g) => g.loading)
  const settled = groups.filter((g) => !g.idle).length
  useEffect(() => {
    const el = ref.current
    if (!el || !hasMore || busy) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return
        const end = el.offsetTop
        if (lastEnd.current !== null && end <= lastEnd.current) return
        lastEnd.current = end
        loadMore()
      },
      { rootMargin: '900px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, busy, settled, loadMore])
  return hasMore ? <div ref={ref} aria-hidden className="h-px" /> : null
}
