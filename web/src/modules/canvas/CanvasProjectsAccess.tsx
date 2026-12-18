import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BottomSheet } from '../../components/common/BottomSheet';
import { CanvasProjectList } from './CanvasProjectList';
import { NewCanvasProjectDialog } from './NewCanvasProjectDialog';
import { useCanvasProjects } from './useCanvasProjects';

export function CanvasProjectsAccess() {
  const { projects, loading } = useCanvasProjects();
  const [picker, setPicker] = useState(false);
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  return <>
    <button type="button" className="mobile-icon" aria-label="无限画布" data-testid="mobile-nav-canvas" disabled={loading} style={{ minWidth: 44, minHeight: 44, fontSize: 13 }} onClick={() => projects.length ? setPicker(true) : setCreating(true)}>画布</button>
    <BottomSheet open={picker} title="无限画布" onClose={() => setPicker(false)} className="mobile-studio-sheet">
      <CanvasProjectList onCreate={() => { setPicker(false); setCreating(true); }} onOpen={id => { setPicker(false); navigate(`/canvas/${id}`); }} />
    </BottomSheet>
    {creating && <NewCanvasProjectDialog onClose={() => setCreating(false)} onCreated={canvas => { setCreating(false); navigate(`/canvas/${canvas.id}`); }} />}
  </>;
}
