import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { I18nProvider } from "@/i18n"
import { FocusChain } from "./FocusChain"

vi.mock("@/services/grpc-client", () => ({ FileServiceClient: {} }))
vi.mock("@/components/common/ChecklistRenderer", () => ({ default: () => null }))
vi.mock("@/components/common/LightMarkdown", () => ({
	default: ({ text }: { text: string }) => <span>{text}</span>,
}))

describe("FocusChain completed count", () => {
	it("does not imply completion when the last item is still open", () => {
		const { rerender } = render(
			<I18nProvider><FocusChain lastProgressMessageText={"- [x] First\n- [ ] Last"} /></I18nProvider>,
		)
		expect(screen.getByText("1/2")).toBeInTheDocument()
		expect(screen.getByText("Last")).toBeInTheDocument()
		rerender(<I18nProvider><FocusChain lastProgressMessageText={"- [x] First\n- [x] Last"} /></I18nProvider>)
		expect(screen.getByText("2/2")).toBeInTheDocument()
		expect(screen.queryByText("Last")).not.toBeInTheDocument()
	})
	it("counts completed items rather than the position of the first incomplete item", () => {
		render(<I18nProvider><FocusChain lastProgressMessageText={"- [ ] First\n- [x] Second\n- [x] Third"} /></I18nProvider>)
		expect(screen.getByText("2/3")).toBeInTheDocument()
		expect(screen.getByText("First")).toBeInTheDocument()
	})
})
