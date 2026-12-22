import { useCallback } from 'react'
import { useNavigate } from 'react-router-dom'

/** Voltar da tela. Aberta direto (link, favorito, "Continuar assistindo" do Google TV) nao ha tela anterior no app e o
 * navigate(-1) nao fazia nada ou saia do site: vai para `fallback`. */
export function useGoBack(fallback: string) {
  const navigate = useNavigate()
  return useCallback(() => {
    if (window.history.state?.idx > 0) navigate(-1)
    else navigate(fallback, { replace: true })
  }, [navigate, fallback])
}
