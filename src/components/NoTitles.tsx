/** Filtros que nao deixam nenhum titulo: diz isso e oferece a saida, em vez de uma tela vazia.
 * `loading-ring`: so aparece depois de 400 ms, para nao piscar enquanto os indices (streaming, genero) chegam. */
export default function NoTitles({ onClear }: { onClear: () => void }) {
  return (
    <div role="status" className="loading-ring mx-4 flex flex-col items-center gap-4 py-12 text-center sm:mx-10">
      <p className="text-body-md text-on-surface-variant">Nenhum título com esses filtros.</p>
      <button onClick={onClear} data-tv-enter="" className="btn-secondary h-11">
        Limpar filtros
      </button>
    </div>
  )
}
