import { statusTone } from "./graph";

export function Badge({ status, dot = false }: { status: string | null | undefined; dot?: boolean }) {
	const tone = statusTone(status);
	if (!tone || !status) return null;
	return (
		<span className={`badge badge-${tone}`}>
			{dot && <span className="dot" />}
			{status}
		</span>
	);
}
