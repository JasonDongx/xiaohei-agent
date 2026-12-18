import { useEffect, useState } from 'react';
import { loadGitStatus } from './files-api.ts';

/**
 * 输入框里仓库名旁边要显示的分支名。
 * 自由对话、不是 git 仓库、HEAD 分离、读取失败时都是 null，输入框就不显示这一块。
 * 换仓库时不会短暂显示上一个仓库的分支；一轮跑完（running 变回 false）和窗口回到前台时重读，
 * 小黑或者用户在别处切了分支，这里会跟上。
 */
export function useGitBranch(workspaceId: string | null, running: boolean): string | null {
  const [shown, setShown] = useState<{ workspaceId: string; branch: string } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const onFocus = () => setTick((value) => value + 1);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  useEffect(() => {
    // 跑着的时候不读，一轮结束再读一次：git status 要扫整个工作区，没必要在小黑改文件时反复跑。
    if (!workspaceId || running) return;
    let current = true;
    loadGitStatus(workspaceId).then(
      (status) => {
        if (current) setShown(status.ok && status.branch ? { workspaceId, branch: status.branch } : null);
      },
      () => {
        if (current) setShown(null);
      },
    );
    return () => {
      current = false;
    };
  }, [workspaceId, running, tick]);

  return shown && shown.workspaceId === workspaceId ? shown.branch : null;
}
