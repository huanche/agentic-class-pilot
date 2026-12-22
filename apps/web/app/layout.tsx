import './style.css';
export const metadata = {
  title: '课堂工作台 · Agentic Class Pilot',
  description: '备课、上课与互动学习',
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
