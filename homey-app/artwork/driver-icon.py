# Draws the panel driver's icon (drivers/panel/assets/icon.svg): a line drawing of the tablet seen
# from its right, as Athom asks of driver icons, and unlike the app icon's front view.
# Run from homey-app/: python artwork/driver-icon.py [line width] [output]
import math, numpy as np, sys
# Flat tablet 48 x 32, mapped onto a quad: the right edge nearer, so the right side shows.
src = [(0,0),(48,0),(48,32),(0,32)]
dst = [(95,215),(735,125),(735,835),(95,745)]
A=[];b=[]
for (x,y),(u,v) in zip(src,dst):
    A.append([x,y,1,0,0,0,-u*x,-u*y]); b.append(u)
    A.append([0,0,0,x,y,1,-v*x,-v*y]); b.append(v)
h=np.append(np.linalg.solve(np.array(A,float),np.array(b,float)),1).reshape(3,3)
def P(x,y):
    u,v,w=h@[x,y,1]; return (u/w,v/w)
def rrect(x0,y0,x1,y1,r,n=10):
    pts=[]
    for cx,cy,a0 in [(x1-r,y0+r,-90),(x1-r,y1-r,0),(x0+r,y1-r,90),(x0+r,y0+r,180)]:
        for i in range(n+1):
            a=math.radians(a0+90*i/n); pts.append(P(cx+r*math.cos(a),cy+r*math.sin(a)))
    return 'M'+'L'.join(f'{u:.0f} {v:.0f}' for u,v in pts)+'Z'
def line(*pts): return 'M'+'L'.join('%.0f %.0f'%P(*p) for p in pts)
W=float(sys.argv[1]) if len(sys.argv)>1 else 44
body=rrect(0,0,48,32,6)
screen=rrect(5.5,5.5,42.5,26.5,2)
# The side, behind the right edge: from just past the top corner to just past the bottom one.
t0=P(44,0.3); b0=P(44,31.7)
side=f'M{t0[0]:.0f} {t0[1]:.0f}L775 150Q800 155 800 180L800 780Q800 805 775 810L{b0[0]:.0f} {b0[1]:.0f}'
tiles=line((19.5,5.5),(19.5,26.5))+line((19.5,16),(42.5,16))
cx,cy=P(24,2.75)
svg=f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 960"><g fill="none" stroke="#000" stroke-width="{W:.0f}" stroke-linecap="round" stroke-linejoin="round"><path d="{body}"/><path d="{side}"/><path d="{screen}"/><path d="{tiles}"/></g><circle cx="{cx:.0f}" cy="{cy:.0f}" r="{W*0.4:.0f}"/></svg>
'''
open(sys.argv[2] if len(sys.argv)>2 else 'drivers/panel/assets/icon.svg','w',newline='').write(svg)
